#[derive(Debug, PartialEq, Eq)]
enum ChunkState {
    SizeLine,
    Data(usize),
    Crlf,
    Done,
}

/// Incremental HTTP/1.1 `Transfer-Encoding: chunked` body decoder supporting arbitrary
/// chunk/read-boundary splits for both streaming SSE and buffered local IPC responses.
pub struct ChunkedBodyDecoder {
    in_buf: Vec<u8>,
    state: ChunkState,
}

impl Default for ChunkedBodyDecoder {
    fn default() -> Self {
        Self::new()
    }
}

impl ChunkedBodyDecoder {
    pub fn new() -> Self {
        Self {
            in_buf: Vec::with_capacity(4096),
            state: ChunkState::SizeLine,
        }
    }

    /// Feeds raw bytes from the HTTP/1.1 transport into `out_buf`, returning `Ok(true)` once
    /// the terminating `0\r\n` chunk has been consumed.
    pub fn push(
        &mut self,
        bytes: &[u8],
        out_buf: &mut Vec<u8>,
        max_out: usize,
    ) -> Result<bool, String> {
        let in_cap = max_out.max(4096);
        if self.in_buf.len().saturating_add(bytes.len()) > in_cap {
            return Err("HTTP chunked input buffer exceeded cap".into());
        }
        self.in_buf.extend_from_slice(bytes);
        loop {
            match self.state {
                ChunkState::SizeLine => {
                    let Some(crlf) = self.in_buf.windows(2).position(|w| w == b"\r\n") else {
                        if self.in_buf.len() > 128 {
                            return Err("HTTP chunk size line exceeded limit".into());
                        }
                        return Ok(false);
                    };
                    let size_str = std::str::from_utf8(&self.in_buf[..crlf])
                        .map_err(|_| "invalid UTF-8 in HTTP chunk size")?
                        .split(';')
                        .next()
                        .unwrap_or("")
                        .trim();
                    let size = usize::from_str_radix(size_str, 16)
                        .map_err(|_| format!("invalid HTTP chunk size '{}'", size_str))?;
                    self.in_buf.drain(..crlf + 2);
                    if size == 0 {
                        self.state = ChunkState::Done;
                        return Ok(true);
                    }
                    self.state = ChunkState::Data(size);
                }
                ChunkState::Data(remaining) => {
                    if self.in_buf.is_empty() {
                        return Ok(false);
                    }
                    let take = remaining.min(self.in_buf.len());
                    if out_buf.len().saturating_add(take) > max_out {
                        return Err("HTTP chunked output exceeded cap".into());
                    }
                    out_buf.extend_from_slice(&self.in_buf[..take]);
                    self.in_buf.drain(..take);
                    let left = remaining - take;
                    if left == 0 {
                        self.state = ChunkState::Crlf;
                    } else {
                        self.state = ChunkState::Data(left);
                        return Ok(false);
                    }
                }
                ChunkState::Crlf => {
                    if self.in_buf.len() < 2 {
                        return Ok(false);
                    }
                    if &self.in_buf[..2] != b"\r\n" {
                        return Err("malformed HTTP chunk terminator".into());
                    }
                    self.in_buf.drain(..2);
                    self.state = ChunkState::SizeLine;
                }
                ChunkState::Done => return Ok(true),
            }
        }
    }
}

/// Decodes a complete HTTP/1.1 `Transfer-Encoding: chunked` payload, enforcing `max_out`
/// and requiring a terminating `0\r\n` chunk.
pub fn decode_chunked(data: &[u8], max_out: usize) -> Result<Vec<u8>, String> {
    let mut decoder = ChunkedBodyDecoder::new();
    let mut out = Vec::new();
    const SLICE_LEN: usize = 64 * 1024;
    let mut done = false;
    for chunk in data.chunks(SLICE_LEN) {
        if decoder.push(chunk, &mut out, max_out)? {
            done = true;
            break;
        }
    }
    if !done {
        return Err("missing terminating 0-length chunk in IPC response".into());
    }
    Ok(out)
}
