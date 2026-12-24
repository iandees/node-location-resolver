//! Builds the initial bucket contents from a planet (or extract) PBF file.
//! The layout is described in ../src/format.ts.

use std::fs;
use std::io::{self, Read};
use std::path::PathBuf;
use std::sync::mpsc;
use std::thread;
use std::time::Duration as StdDuration;

use anyhow::{Context, Result, bail, ensure};
use chrono::{DateTime, Duration, SecondsFormat, Utc};
use clap::Parser;
use osmpbf::{Blob, BlobDecode, BlobReader};
use rayon::prelude::*;
use ureq::ResponseExt;

const PAGE_SIZE: u64 = 65536;
const BLOCK_SIZE: usize = 256;
const BLOCKS_PER_PAGE: usize = PAGE_SIZE as usize / BLOCK_SIZE;
const PAGE_MAGIC: &[u8; 4] = b"NLR1";
const BLOBS_PER_BATCH: usize = 64;
/// How far before the newest node in the file replication restarts. Replaying
/// diffs the file already includes is harmless; skipping any is not.
const REPLAY_MARGIN_HOURS: i64 = 3;
/// The search for that sequence looks no further back than this.
const MAX_SEQUENCES_BACK: u64 = 1_000_000;

#[derive(Parser)]
struct Args {
    /// Planet or extract, sorted by type then id: a path, an http(s) URL, or
    /// `-` for standard input.
    input: String,
    /// Empty directory that will mirror the bucket.
    out: PathBuf,
    #[arg(long, default_value = "https://planet.openstreetmap.org/replication/minute")]
    replication_url: String,
    /// Start replication after this sequence instead of working it out from the file.
    #[arg(long)]
    sequence: Option<u64>,
}

struct Node {
    id: i64,
    lon: i32,
    lat: i32,
    millis: i64,
}

#[derive(Default)]
struct Block {
    nodes: Vec<Node>,
    past_nodes: bool,
}

fn decode(blob: &Blob) -> Result<Block> {
    let mut block = Block::default();
    let BlobDecode::OsmData(data) = blob.decode()? else {
        return Ok(block);
    };
    for group in data.groups() {
        for n in group.nodes() {
            block.nodes.push(Node {
                id: n.id(),
                lon: n.decimicro_lon(),
                lat: n.decimicro_lat(),
                millis: n.info().milli_timestamp().unwrap_or(0),
            });
        }
        for n in group.dense_nodes() {
            block.nodes.push(Node {
                id: n.id(),
                lon: n.decimicro_lon(),
                lat: n.decimicro_lat(),
                millis: n.info().map_or(0, |i| i.milli_timestamp()),
            });
        }
        block.past_nodes |= group.ways().next().is_some();
    }
    Ok(block)
}

/// Encodes a block from its nodes, in id order. See ../src/format.ts.
fn encode_block(nodes: &[(u8, i32, i32)], out: &mut Vec<u8>) {
    if nodes.is_empty() {
        return;
    }
    out.push(0); // no deleted nodes in a fresh build
    let bitmap = out.len();
    out.resize(bitmap + BLOCK_SIZE / 8, 0);
    let (mut last_lon, mut last_lat) = (0i32, 0i32);
    for &(slot, lon, lat) in nodes {
        out[bitmap + usize::from(slot) / 8] |= 1 << (slot % 8);
        for delta in [lon.wrapping_sub(last_lon), lat.wrapping_sub(last_lat)] {
            let mut value = ((delta << 1) ^ (delta >> 31)) as u32;
            while value >= 0x80 {
                out.push(value as u8 | 0x80);
                value >>= 7;
            }
            out.push(value as u8);
        }
        (last_lon, last_lat) = (lon, lat);
    }
}

/// `nodes` are (slot, lon, lat) in slot order.
fn encode_page(nodes: &[(u16, i32, i32)]) -> Vec<u8> {
    let header = 4 + 4 * (BLOCKS_PER_PAGE + 1);
    let mut page = Vec::with_capacity(header + nodes.len() * 6);
    page.extend_from_slice(PAGE_MAGIC);
    page.resize(header, 0);
    let mut rest = nodes;
    let mut block = Vec::with_capacity(BLOCK_SIZE);
    for index in 0..=BLOCKS_PER_PAGE {
        let offset = (page.len() as u32).to_le_bytes();
        page[4 + index * 4..8 + index * 4].copy_from_slice(&offset);
        let count = rest.partition_point(|n| usize::from(n.0) / BLOCK_SIZE <= index);
        block.clear();
        block.extend(rest[..count].iter().map(|&(slot, lon, lat)| (slot as u8, lon, lat)));
        encode_block(&block, &mut page);
        rest = &rest[count..];
    }
    page
}

/// Accumulates one page at a time, which works because node ids arrive in order.
struct PageWriter {
    out: PathBuf,
    page: Option<u64>,
    nodes: Vec<(u16, i32, i32)>,
    last_id: i64,
    pages: u64,
}

impl PageWriter {
    fn new(out: PathBuf) -> Self {
        Self { out, page: None, nodes: Vec::new(), last_id: 0, pages: 0 }
    }

    fn add(&mut self, node: &Node) -> Result<()> {
        ensure!(node.id > self.last_id, "input is not sorted by id at node {}", node.id);
        self.last_id = node.id;
        let page = node.id as u64 / PAGE_SIZE;
        if self.page != Some(page) {
            self.flush()?;
            self.page = Some(page);
        }
        self.nodes.push(((node.id as u64 % PAGE_SIZE) as u16, node.lon, node.lat));
        Ok(())
    }

    fn flush(&mut self) -> Result<()> {
        let Some(page) = self.page.take() else {
            return Ok(());
        };
        // Renamed into place so that finished pages can be uploaded and removed
        // while the build is still running.
        let partial = self.out.join("page.partial");
        let path = self.out.join("nodes").join(page.to_string());
        fs::write(&partial, encode_page(&self.nodes))
            .and_then(|()| fs::rename(&partial, &path))
            .with_context(|| format!("writing {}", path.display()))?;
        self.nodes.clear();
        self.pages += 1;
        Ok(())
    }
}

/// Reads a replication state file into its sequence number and timestamp.
fn fetch_state(url: &str) -> Result<(u64, DateTime<Utc>)> {
    let text = ureq::get(url)
        .header("User-Agent", "node-location-resolver")
        .call()
        .and_then(|mut r| r.body_mut().read_to_string())
        .with_context(|| format!("GET {url}"))?;
    let field = |name: &str| {
        text.lines()
            .find_map(|l| l.strip_prefix(name)?.strip_prefix('='))
            .with_context(|| format!("no {name} in {url}"))
    };
    let timestamp = field("timestamp")?.replace("\\:", ":");
    Ok((field("sequenceNumber")?.parse()?, DateTime::parse_from_rfc3339(&timestamp)?.to_utc()))
}

fn sequence_state(base: &str, sequence: u64) -> Result<(u64, DateTime<Utc>)> {
    let s = format!("{sequence:09}");
    fetch_state(&format!("{base}/{}/{}/{}.state.txt", &s[0..3], &s[3..6], &s[6..]))
}

/// The newest sequence published at or before `target`.
fn find_sequence(base: &str, target: DateTime<Utc>) -> Result<(u64, DateTime<Utc>)> {
    let latest = fetch_state(&format!("{base}/state.txt"))?;
    if latest.1 <= target {
        return Ok(latest);
    }
    let (mut low, mut high) = (latest.0.saturating_sub(MAX_SEQUENCES_BACK), latest.0);
    let mut found = None;
    while high - low > 1 {
        let middle = low + (high - low) / 2;
        let state = sequence_state(base, middle)?;
        if state.1 <= target {
            low = middle;
            found = Some(state);
        } else {
            high = middle;
        }
    }
    found.context("the input is too old for this replication feed; pass --sequence")
}

/// A download that reconnects where it left off, since a planet takes long
/// enough to fetch that a dropped connection is likely.
struct HttpReader {
    agent: ureq::Agent,
    /// After redirects, so a resume can't switch to a newer "latest" file.
    url: String,
    body: Box<dyn Read + Send + Sync>,
    position: u64,
    length: u64,
    failures: u32,
}

const MAX_FAILURES: u32 = 20;

impl HttpReader {
    fn open(url: &str) -> Result<Self> {
        let agent: ureq::Agent = ureq::Agent::config_builder()
            .timeout_connect(Some(StdDuration::from_secs(30)))
            .timeout_recv_response(Some(StdDuration::from_secs(60)))
            // Bounds a stalled connection; a healthy one just resumes.
            .timeout_recv_body(Some(StdDuration::from_secs(600)))
            .build()
            .into();
        let response = agent
            .get(url)
            .header("User-Agent", "node-location-resolver")
            .call()
            .with_context(|| format!("GET {url}"))?;
        let resolved = response.get_uri().to_string();
        let length = response.body().content_length().context("server sent no Content-Length")?;
        eprintln!("streaming {resolved} ({length} bytes)");
        let body = Box::new(response.into_body().into_reader());
        Ok(Self { agent, url: resolved, body, position: 0, length, failures: 0 })
    }

    fn resume(&mut self) -> Result<()> {
        let response = self
            .agent
            .get(&self.url)
            .header("User-Agent", "node-location-resolver")
            .header("Range", &format!("bytes={}-", self.position))
            .call()?;
        ensure!(response.status() == 206, "server ignored the range request");
        self.body = Box::new(response.into_body().into_reader());
        Ok(())
    }
}

impl Read for HttpReader {
    fn read(&mut self, buffer: &mut [u8]) -> io::Result<usize> {
        loop {
            if self.position == self.length || buffer.is_empty() {
                return Ok(0);
            }
            let problem = match self.body.read(buffer) {
                Ok(0) => "connection closed early".to_string(),
                Ok(n) => {
                    self.position += n as u64;
                    self.failures = 0;
                    return Ok(n);
                }
                Err(e) => e.to_string(),
            };
            loop {
                self.failures += 1;
                if self.failures > MAX_FAILURES {
                    return Err(io::Error::other(format!("download failed: {problem}")));
                }
                eprintln!("{problem}; resuming at byte {}", self.position);
                thread::sleep(StdDuration::from_secs(u64::from(self.failures.min(12)) * 5 - 4));
                match self.resume() {
                    Ok(()) => break,
                    Err(e) => eprintln!("resume failed: {e}"),
                }
            }
        }
    }
}

fn open_input(input: &str) -> Result<Box<dyn Read + Send>> {
    Ok(if input == "-" {
        Box::new(io::stdin())
    } else if input.starts_with("https://") || input.starts_with("http://") {
        Box::new(HttpReader::open(input)?)
    } else {
        Box::new(fs::File::open(input).with_context(|| format!("opening {input}"))?)
    })
}

fn main() -> Result<()> {
    let args = Args::parse();
    let pages_dir = args.out.join("nodes");
    if pages_dir.exists() || args.out.join("state.json").exists() {
        bail!("{} already holds a build", args.out.display());
    }
    let input = open_input(&args.input)?;
    fs::create_dir_all(&pages_dir)?;

    // Read ahead on another thread so the download continues during decoding.
    let (send, receive) = mpsc::sync_channel(2 * BLOBS_PER_BATCH);
    thread::spawn(move || {
        for blob in BlobReader::new(io::BufReader::with_capacity(1 << 20, input)) {
            let failed = blob.is_err();
            if send.send(blob).is_err() || failed {
                break;
            }
        }
    });

    let mut writer = PageWriter::new(args.out.clone());
    let mut blobs = receive.into_iter();
    let (mut count, mut newest, mut batches) = (0u64, 0i64, 0u64);
    loop {
        let batch: Vec<Blob> = blobs
            .by_ref()
            .take(BLOBS_PER_BATCH)
            .collect::<Result<_, _>>()
            .context("reading input")?;
        // Every complete planet or extract has ways after its nodes, so ending
        // without any means the input was cut short.
        ensure!(!batch.is_empty(), "input ended before any ways; is it truncated?");
        // Decompression and decoding dominate, so only those run in parallel.
        let blocks: Vec<Block> = batch.par_iter().map(decode).collect::<Result<_>>()?;
        for block in &blocks {
            for node in &block.nodes {
                writer.add(node)?;
                newest = newest.max(node.millis);
            }
            count += block.nodes.len() as u64;
        }
        if blocks.iter().any(|b| b.past_nodes) {
            break;
        }
        batches += 1;
        if batches % 20 == 0 {
            eprintln!("{count} nodes, last id {}", writer.last_id);
        }
    }
    writer.flush()?;
    ensure!(count > 0, "no nodes in input");

    let (sequence, timestamp) = match args.sequence {
        Some(sequence) => sequence_state(&args.replication_url, sequence)?,
        None => {
            ensure!(newest > 0, "input has no node timestamps; pass --sequence");
            let newest = DateTime::from_timestamp_millis(newest).context("bad node timestamp")?;
            find_sequence(&args.replication_url, newest - Duration::hours(REPLAY_MARGIN_HOURS))?
        }
    };
    let timestamp = timestamp.to_rfc3339_opts(SecondsFormat::Secs, true);
    // Written last, so that a partial build is never mistaken for a complete one.
    fs::write(
        args.out.join("state.json"),
        format!("{{\"sequence\":{sequence},\"timestamp\":\"{timestamp}\"}}"),
    )?;
    eprintln!("{count} nodes in {} pages; replication resumes after {sequence} ({timestamp})", writer.pages);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The same bytes are asserted in ../test/api.test.ts.
    #[test]
    fn matches_the_worker_encoding() {
        let page = encode_page(&[(1, 5, -6), (3, 1_800_000_000, 900_000_000), (256, -1_800_000_000, -900_000_000)]);
        let hex: String = page[4 + 4 * 257..].iter().map(|b| format!("{b:02x}")).collect();
        println!("{hex}");
        assert_eq!(page[..4], *PAGE_MAGIC);
        assert_eq!(hex, GOLDEN);
    }

    const GOLDEN: &str = "000a000000000000000000000000000000000000000000000000000000000000000a0bf6c7ceb40d8ca4a7da06000100000000000000000000000000000000000000000000000000000000000000ffc7ceb40dffa3a7da06";
}
