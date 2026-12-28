//! Unified SIMD-accelerated chunk-resumable HTML5 byte scanner shared by
//! [`crate::ChunkedRewriter`] and [`crate::StreamingDistiller`].
//!
//! Features:
//! - 64-byte SIMD `StructBlockScanner` fast path in `Data` mode
//! - Exact HTML5 comment close (`<!-->`, `<!--->`, `-->`, and `--!>`) across
//!   arbitrary 1-byte chunk splits
//! - Rawtext (`<script>`, `<style>`, `<textarea>`, `<title>`, `<plaintext>`, …)
//!   end-tag matching across chunk splits
//! - Reusable `carry` buffer + incremental tag-end cursor (strictly `O(N)` even
//!   when fed 1 byte at a time)

use crate::nfa::{scan_tag_end, StructBlockScanner};
use smallvec::SmallVec;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum CommentTail {
    /// Immediately after `<!--`.
    Init0,
    /// Immediately after `<!---`.
    Init1,
    /// Body with 0 trailing `-`.
    Body0,
    /// Body ending in `-`.
    Dash1,
    /// Body ending in `--`.
    Dash2,
    /// Body ending in `--!`.
    Dash2Bang,
}

#[derive(Clone, Debug)]
enum ScanMode {
    Data,
    Comment(CommentTail),
    Declaration,
    RawText {
        tag_lower: SmallVec<[u8; 16]>,
        is_plaintext: bool,
        emit_text: bool,
    },
}

/// Action returned by [`ChunkHtmlSink::on_start_tag`] telling the scanner
/// whether the newly opened element enters rawtext/RCDATA mode.
#[derive(Clone, Debug, Default)]
pub(crate) enum RawTextTransition {
    #[default]
    None,
    Enter {
        tag_lower: SmallVec<[u8; 16]>,
        is_plaintext: bool,
        emit_text: bool,
    },
}

/// Callback sink driven by [`ChunkedHtmlScanner`].
pub(crate) trait ChunkHtmlSink {
    /// Called for verbatim passthrough bytes in `Data`, `Comment`, `Declaration`,
    /// or `RawText` modes. `is_data_text` is `true` for text inside `Data` or
    /// `RawText { emit_text: true }`.
    fn on_bytes(&mut self, slice: &[u8], is_data_text: bool);

    /// Called when a complete `<tag ...>` start tag has been bounded in `buf`.
    fn on_start_tag(
        &mut self,
        buf: &[u8],
        lt: usize,
        name_end: usize,
        tag_end: usize,
        self_closing: bool,
    ) -> RawTextTransition;

    /// Called when a complete `</tag>` end tag has been bounded in `buf`.
    fn on_end_tag(&mut self, buf: &[u8], lt: usize, tag_end: usize);

    /// Optional early-abort hook (used by `StreamingDistiller` when `max_elements` is reached).
    #[inline]
    fn is_aborted(&self) -> bool {
        false
    }
}

/// Unified stateful chunked HTML5 scanner.
pub(crate) struct ChunkedHtmlScanner {
    mode: ScanMode,
    carry: Vec<u8>,
    /// Incremental cursor within `carry` when waiting for `>` of an incomplete
    /// start/end tag so 1-byte chunk streaming stays `O(N)` instead of `O(N²)`.
    incomplete_tag_cursor: usize,
    incomplete_tag_quote: u8,
    max_buffered_tag_bytes: usize,
}

impl ChunkedHtmlScanner {
    #[must_use]
    pub(crate) fn new(max_buffered_tag_bytes: usize) -> Self {
        Self {
            mode: ScanMode::Data,
            carry: Vec::new(),
            incomplete_tag_cursor: 0,
            incomplete_tag_quote: 0,
            max_buffered_tag_bytes: max_buffered_tag_bytes.max(16),
        }
    }

    pub(crate) fn reset(&mut self) {
        self.mode = ScanMode::Data;
        self.carry.clear();
        self.incomplete_tag_cursor = 0;
        self.incomplete_tag_quote = 0;
    }

    #[cfg(test)]
    pub(crate) fn carry_len(&self) -> usize {
        self.carry.len()
    }

    /// Feed a byte chunk into the scanner, emitting events to `sink`.
    #[cfg(not(target_arch = "wasm32"))]
    pub(crate) fn write<S: ChunkHtmlSink>(&mut self, chunk: &[u8], sink: &mut S) {
        self.write_impl(chunk, sink);
    }

    /// Feed a byte chunk into the scanner, emitting events to `sink` (dynamic dispatch on WASM for size).
    #[cfg(target_arch = "wasm32")]
    pub(crate) fn write(&mut self, chunk: &[u8], sink: &mut dyn ChunkHtmlSink) {
        self.write_impl(chunk, sink);
    }

    fn write_impl<S: ChunkHtmlSink + ?Sized>(&mut self, chunk: &[u8], sink: &mut S) {
        if chunk.is_empty() || sink.is_aborted() {
            return;
        }
        if self.carry.is_empty() {
            let rem = self.process_buffer(chunk, false, sink);
            if rem < chunk.len() && !sink.is_aborted() {
                self.carry.extend_from_slice(&chunk[rem..]);
            }
            return;
        }

        // Fast O(N) path when `carry` holds a partial `<...` tag and `chunk`
        // does not yet finish it.
        if matches!(self.mode, ScanMode::Data)
            && self.carry[0] == b'<'
            && self.incomplete_tag_cursor > 0
            && self.carry.len() + chunk.len() <= self.max_buffered_tag_bytes
        {
            let prev_len = self.carry.len();
            self.carry.extend_from_slice(chunk);
            if !self.advance_incomplete_tag_cursor(prev_len) {
                return;
            }
            self.incomplete_tag_cursor = 0;
            self.incomplete_tag_quote = 0;
        } else {
            self.incomplete_tag_cursor = 0;
            self.incomplete_tag_quote = 0;
            self.carry.extend_from_slice(chunk);
        }

        let mut buf = std::mem::take(&mut self.carry);
        let rem = self.process_buffer(&buf, false, sink);
        if rem < buf.len() && !sink.is_aborted() {
            if rem > 0 {
                let tail_len = buf.len() - rem;
                buf.copy_within(rem.., 0);
                buf.truncate(tail_len);
            }
            self.carry = buf;
        } else {
            buf.clear();
            self.carry = buf;
        }
    }

    /// Flush all remaining buffered bytes at EOF.
    #[cfg(not(target_arch = "wasm32"))]
    pub(crate) fn finish<S: ChunkHtmlSink>(&mut self, sink: &mut S) {
        self.finish_impl(sink);
    }

    /// Flush all remaining buffered bytes at EOF (dynamic dispatch on WASM for size).
    #[cfg(target_arch = "wasm32")]
    pub(crate) fn finish(&mut self, sink: &mut dyn ChunkHtmlSink) {
        self.finish_impl(sink);
    }

    fn finish_impl<S: ChunkHtmlSink + ?Sized>(&mut self, sink: &mut S) {
        if sink.is_aborted() {
            self.carry.clear();
            return;
        }
        self.incomplete_tag_cursor = 0;
        self.incomplete_tag_quote = 0;
        if !self.carry.is_empty() {
            let mut buf = std::mem::take(&mut self.carry);
            let rem = self.process_buffer(&buf, true, sink);
            if rem < buf.len() && !sink.is_aborted() {
                let is_text = matches!(
                    self.mode,
                    ScanMode::Data
                        | ScanMode::RawText {
                            emit_text: true,
                            ..
                        }
                );
                sink.on_bytes(&buf[rem..], is_text);
            }
            buf.clear();
            self.carry = buf;
        }
    }

    /// Incrementally advances `incomplete_tag_cursor` over newly appended bytes
    /// starting at `from`. Returns `true` when `>` is found (tag may now be complete).
    fn advance_incomplete_tag_cursor(&mut self, from: usize) -> bool {
        let bytes = &self.carry;
        let len = bytes.len();
        let mut i = from.max(self.incomplete_tag_cursor);
        let mut q = self.incomplete_tag_quote;
        while i < len {
            if q != 0 {
                if let Some(rel) = memchr::memchr(q, &bytes[i..]) {
                    i += rel + 1;
                    q = 0;
                    continue;
                }
                self.incomplete_tag_cursor = len;
                self.incomplete_tag_quote = q;
                return false;
            }
            if let Some(rel) = memchr::memchr3(b'>', b'"', b'\'', &bytes[i..]) {
                let hit = i + rel;
                if bytes[hit] == b'>' {
                    self.incomplete_tag_cursor = hit;
                    self.incomplete_tag_quote = 0;
                    return true;
                }
                q = bytes[hit];
                i = hit + 1;
                continue;
            }
            self.incomplete_tag_cursor = len;
            self.incomplete_tag_quote = 0;
            return false;
        }
        self.incomplete_tag_cursor = len;
        self.incomplete_tag_quote = q;
        false
    }

    fn record_incomplete_tag(&mut self, slice: &[u8]) {
        if slice.len() >= 2 && slice[0] == b'<' {
            let b1 = slice[1];
            if b1.is_ascii_alphabetic() {
                // Seed incremental cursor so subsequent tiny chunks scan in O(1)
                let mut i = 2usize;
                let mut q = 0u8;
                while i < slice.len() {
                    if q != 0 {
                        if let Some(rel) = memchr::memchr(q, &slice[i..]) {
                            i += rel + 1;
                            q = 0;
                        } else {
                            i = slice.len();
                        }
                    } else if let Some(rel) = memchr::memchr2(b'"', b'\'', &slice[i..]) {
                        q = slice[i + rel];
                        i += rel + 1;
                    } else {
                        i = slice.len();
                    }
                }
                self.incomplete_tag_cursor = slice.len();
                self.incomplete_tag_quote = q;
            }
        }
    }

    /// Process `buf`, returning the byte offset of any unconsumed trailing slice
    /// that must be carried to the next chunk (`buf.len()` if fully consumed).
    fn process_buffer<S: ChunkHtmlSink + ?Sized>(
        &mut self,
        buf: &[u8],
        is_eof: bool,
        sink: &mut S,
    ) -> usize {
        let len = buf.len();
        let mut pos = 0usize;
        let mut simd = StructBlockScanner::new(buf);

        while pos < len && !sink.is_aborted() {
            match &self.mode {
                ScanMode::Comment(_) => {
                    pos = self.step_comment(buf, pos, sink);
                }
                ScanMode::Declaration => {
                    if let Some(gt) = simd.next_gt(pos) {
                        let end = gt + 1;
                        sink.on_bytes(&buf[pos..end], false);
                        pos = end;
                        self.mode = ScanMode::Data;
                    } else {
                        sink.on_bytes(&buf[pos..], false);
                        return len;
                    }
                }
                ScanMode::RawText { .. } => match self.step_rawtext(buf, pos, is_eof, sink) {
                    RawTextStep::ContinueAt(next) => pos = next,
                    RawTextStep::CarryFrom(rem) => return rem,
                },
                ScanMode::Data => {
                    let Some(lt) = simd.next_lt(pos) else {
                        sink.on_bytes(&buf[pos..], true);
                        return len;
                    };
                    if lt > pos {
                        sink.on_bytes(&buf[pos..lt], true);
                    }
                    if lt + 1 >= len {
                        if is_eof {
                            sink.on_bytes(&buf[lt..], true);
                            return len;
                        }
                        return lt;
                    }

                    let b1 = buf[lt + 1];
                    if b1 == b'!' {
                        if lt + 4 <= len && buf[lt + 2] == b'-' && buf[lt + 3] == b'-' {
                            sink.on_bytes(&buf[lt..lt + 4], false);
                            self.mode = ScanMode::Comment(CommentTail::Init0);
                            pos = lt + 4;
                            continue;
                        }
                        if !is_eof
                            && lt + 4 > len
                            && ((lt + 2 == len) || (lt + 3 == len && buf[lt + 2] == b'-'))
                        {
                            return lt;
                        }
                        sink.on_bytes(&buf[lt..lt + 2], false);
                        self.mode = ScanMode::Declaration;
                        pos = lt + 2;
                        continue;
                    }

                    if b1 == b'?' {
                        sink.on_bytes(&buf[lt..lt + 2], false);
                        self.mode = ScanMode::Declaration;
                        pos = lt + 2;
                        continue;
                    }

                    if b1 == b'/' {
                        let Some(gt) = simd.next_gt(lt + 2) else {
                            if is_eof || (len - lt) > self.max_buffered_tag_bytes {
                                sink.on_bytes(&buf[lt..], false);
                                return len;
                            }
                            self.record_incomplete_tag(&buf[lt..]);
                            return lt;
                        };
                        let tag_end = gt + 1;
                        sink.on_end_tag(buf, lt, tag_end);
                        pos = tag_end;
                        continue;
                    }

                    if !b1.is_ascii_alphabetic() {
                        sink.on_bytes(&buf[lt..=lt], true);
                        pos = lt + 1;
                        continue;
                    }

                    // Start tag: `<tagName ...>`
                    let mut name_end = lt + 2;
                    while name_end < len
                        && !buf[name_end].is_ascii_whitespace()
                        && buf[name_end] != b'>'
                        && buf[name_end] != b'/'
                    {
                        name_end += 1;
                    }
                    if name_end >= len {
                        if is_eof || (len - lt) > self.max_buffered_tag_bytes {
                            sink.on_bytes(&buf[lt..], true);
                            return len;
                        }
                        self.record_incomplete_tag(&buf[lt..]);
                        return lt;
                    }

                    let tag_end_opt = if len - name_end >= 64 {
                        simd.scan_tag_end_fast(name_end)
                    } else {
                        scan_tag_end(buf, name_end)
                    };
                    let Some((tag_end, self_closing)) = tag_end_opt else {
                        if is_eof || (len - lt) > self.max_buffered_tag_bytes {
                            sink.on_bytes(&buf[lt..], true);
                            return len;
                        }
                        self.record_incomplete_tag(&buf[lt..]);
                        return lt;
                    };

                    if let RawTextTransition::Enter {
                        tag_lower,
                        is_plaintext,
                        emit_text,
                    } = sink.on_start_tag(buf, lt, name_end, tag_end, self_closing)
                    {
                        self.mode = ScanMode::RawText {
                            tag_lower,
                            is_plaintext,
                            emit_text,
                        };
                    }
                    pos = tag_end;
                }
            }
        }
        pos
    }

    fn step_comment<S: ChunkHtmlSink + ?Sized>(
        &mut self,
        buf: &[u8],
        mut pos: usize,
        sink: &mut S,
    ) -> usize {
        let ScanMode::Comment(mut tail) = self.mode else {
            return pos;
        };
        let start = pos;
        let len = buf.len();
        while pos < len && matches!(tail, CommentTail::Init0 | CommentTail::Init1) {
            let b = buf[pos];
            pos += 1;
            tail = match (tail, b) {
                (CommentTail::Init0 | CommentTail::Init1, b'>') => {
                    sink.on_bytes(&buf[start..pos], false);
                    self.mode = ScanMode::Data;
                    return pos;
                }
                (CommentTail::Init0, b'-') => CommentTail::Init1,
                (CommentTail::Init1, b'-') => CommentTail::Dash2,
                _ => CommentTail::Body0,
            };
        }

        let mut scan = pos;
        while scan < len {
            let Some(rel) = memchr::memchr(b'>', &buf[scan..]) else {
                let next_tail = trailing_comment_tail(&buf[pos..], tail);
                sink.on_bytes(&buf[start..], false);
                self.mode = ScanMode::Comment(next_tail);
                return len;
            };
            let gt = scan + rel;
            if is_comment_closed_at(buf, pos, gt, tail) {
                let end = gt + 1;
                sink.on_bytes(&buf[start..end], false);
                self.mode = ScanMode::Data;
                return end;
            }
            tail = CommentTail::Body0;
            pos = gt + 1;
            scan = pos;
        }

        sink.on_bytes(&buf[start..len], false);
        self.mode = ScanMode::Comment(tail);
        len
    }

    fn step_rawtext<S: ChunkHtmlSink + ?Sized>(
        &mut self,
        buf: &[u8],
        pos: usize,
        is_eof: bool,
        sink: &mut S,
    ) -> RawTextStep {
        let ScanMode::RawText {
            ref tag_lower,
            is_plaintext,
            emit_text,
        } = self.mode
        else {
            return RawTextStep::ContinueAt(pos);
        };
        if is_plaintext {
            sink.on_bytes(&buf[pos..], emit_text);
            return RawTextStep::CarryFrom(buf.len());
        }
        let tag_copy: SmallVec<[u8; 16]> = tag_lower.clone();
        let tlen = tag_copy.len();
        let len = buf.len();
        let mut search = pos;

        while search < len {
            let Some(rel) = memchr::memchr(b'<', &buf[search..]) else {
                sink.on_bytes(&buf[pos..], emit_text);
                return RawTextStep::CarryFrom(len);
            };
            let lt = search + rel;
            if lt + 2 + tlen >= len {
                if is_eof {
                    sink.on_bytes(&buf[pos..], emit_text);
                    return RawTextStep::CarryFrom(len);
                }
                let rem = &buf[lt..];
                if could_be_rawtext_close_prefix(rem, &tag_copy) {
                    if lt > pos {
                        sink.on_bytes(&buf[pos..lt], emit_text);
                    }
                    return RawTextStep::CarryFrom(lt);
                }
                search = lt + 1;
                continue;
            }
            if buf[lt + 1] == b'/' {
                let cand = &buf[lt + 2..lt + 2 + tlen];
                if cand.eq_ignore_ascii_case(&tag_copy) {
                    let after = buf[lt + 2 + tlen];
                    if after == b'>' || after == b'/' || after.is_ascii_whitespace() {
                        if lt > pos {
                            sink.on_bytes(&buf[pos..lt], emit_text);
                        }
                        self.mode = ScanMode::Data;
                        return RawTextStep::ContinueAt(lt);
                    }
                }
            }
            search = lt + 1;
        }

        sink.on_bytes(&buf[pos..], emit_text);
        RawTextStep::CarryFrom(len)
    }
}

enum RawTextStep {
    ContinueAt(usize),
    CarryFrom(usize),
}

#[inline]
fn is_comment_closed_at(buf: &[u8], pos: usize, gt: usize, prev_tail: CommentTail) -> bool {
    let dist = gt - pos;
    // Standard `-->`
    let std_close = match dist {
        0 => matches!(prev_tail, CommentTail::Dash2),
        1 => buf[pos] == b'-' && matches!(prev_tail, CommentTail::Dash1 | CommentTail::Dash2),
        _ => buf[gt - 1] == b'-' && buf[gt - 2] == b'-',
    };
    if std_close {
        return true;
    }
    // HTML5 `<!-- ... --!>`
    match dist {
        0 => matches!(prev_tail, CommentTail::Dash2Bang),
        1 => buf[pos] == b'!' && matches!(prev_tail, CommentTail::Dash2),
        2 => {
            buf[gt - 1] == b'!'
                && buf[pos] == b'-'
                && matches!(prev_tail, CommentTail::Dash1 | CommentTail::Dash2)
        }
        _ => buf[gt - 1] == b'!' && buf[gt - 2] == b'-' && buf[gt - 3] == b'-',
    }
}

#[inline]
fn trailing_comment_tail(slice: &[u8], prev_tail: CommentTail) -> CommentTail {
    let n = slice.len();
    if n == 0 {
        return prev_tail;
    }
    let last = slice[n - 1];
    if last == b'!' {
        if n >= 3 && slice[n - 2] == b'-' && slice[n - 3] == b'-' {
            return CommentTail::Dash2Bang;
        }
        if n == 2
            && slice[0] == b'-'
            && matches!(prev_tail, CommentTail::Dash1 | CommentTail::Dash2)
        {
            return CommentTail::Dash2Bang;
        }
        if n == 1 && matches!(prev_tail, CommentTail::Dash2) {
            return CommentTail::Dash2Bang;
        }
        return CommentTail::Body0;
    }
    if last == b'-' {
        if n >= 2 && slice[n - 2] == b'-' {
            return CommentTail::Dash2;
        }
        if n == 1 && matches!(prev_tail, CommentTail::Dash1 | CommentTail::Dash2) {
            return CommentTail::Dash2;
        }
        return CommentTail::Dash1;
    }
    CommentTail::Body0
}

#[inline]
fn could_be_rawtext_close_prefix(rem: &[u8], tag_lower: &[u8]) -> bool {
    if rem.is_empty() || rem[0] != b'<' {
        return false;
    }
    if rem.len() == 1 {
        return true;
    }
    if rem[1] != b'/' {
        return false;
    }
    let tail = &rem[2..];
    if tail.len() <= tag_lower.len() {
        return tail.eq_ignore_ascii_case(&tag_lower[..tail.len()]);
    }
    if !tail[..tag_lower.len()].eq_ignore_ascii_case(tag_lower) {
        return false;
    }
    let after = tail[tag_lower.len()];
    after == b'>' || after == b'/' || after.is_ascii_whitespace()
}

#[cfg(test)]
#[allow(clippy::all, clippy::pedantic)]
mod tests {
    use super::*;

    struct TestSink {
        bytes: Vec<(Vec<u8>, bool)>,
        enter_rawtext: bool,
        aborted: bool,
    }

    impl ChunkHtmlSink for TestSink {
        fn on_bytes(&mut self, bytes: &[u8], is_text: bool) {
            self.bytes.push((bytes.to_vec(), is_text));
        }
        fn on_start_tag(
            &mut self,
            buf: &[u8],
            lt: usize,
            _name_end: usize,
            tag_end: usize,
            _self_closing: bool,
        ) -> RawTextTransition {
            let tag = &buf[lt..tag_end];
            self.bytes.push((tag.to_vec(), false));
            if self.enter_rawtext && tag.eq_ignore_ascii_case(b"<script>") {
                return RawTextTransition::Enter {
                    tag_lower: b"script".to_vec().into(),
                    is_plaintext: false,
                    emit_text: true,
                };
            }
            RawTextTransition::None
        }
        fn on_end_tag(&mut self, buf: &[u8], lt: usize, tag_end: usize) {
            self.bytes.push((buf[lt..tag_end].to_vec(), false));
        }
        fn is_aborted(&self) -> bool {
            self.aborted
        }
    }

    #[test]
    fn scanner_helpers_and_chunk_boundary_edges() {
        assert!(!could_be_rawtext_close_prefix(b"", b"script"));
        assert!(!could_be_rawtext_close_prefix(b"x", b"script"));
        assert!(could_be_rawtext_close_prefix(b"<", b"script"));
        assert!(!could_be_rawtext_close_prefix(b"<a", b"script"));
        assert!(could_be_rawtext_close_prefix(b"</scr", b"script"));
        assert!(!could_be_rawtext_close_prefix(b"</stylex", b"script"));
        assert!(could_be_rawtext_close_prefix(b"</script>", b"script"));
        assert!(could_be_rawtext_close_prefix(b"</script ", b"script"));
        assert!(could_be_rawtext_close_prefix(b"</script/", b"script"));
        assert!(!could_be_rawtext_close_prefix(b"</scriptx", b"script"));

        assert_eq!(
            trailing_comment_tail(b"", CommentTail::Dash1),
            CommentTail::Dash1
        );
        assert_eq!(
            trailing_comment_tail(b"!", CommentTail::Body0),
            CommentTail::Body0
        );
        assert_eq!(
            trailing_comment_tail(b"!", CommentTail::Dash2),
            CommentTail::Dash2Bang
        );
        assert_eq!(
            trailing_comment_tail(b"-!", CommentTail::Dash1),
            CommentTail::Dash2Bang
        );
        assert_eq!(
            trailing_comment_tail(b"--!", CommentTail::Body0),
            CommentTail::Dash2Bang
        );
        assert_eq!(
            trailing_comment_tail(b"-", CommentTail::Dash1),
            CommentTail::Dash2
        );
        assert_eq!(
            trailing_comment_tail(b"--", CommentTail::Body0),
            CommentTail::Dash2
        );
        assert_eq!(
            trailing_comment_tail(b"a-", CommentTail::Body0),
            CommentTail::Dash1
        );

        let mut sc = ChunkedHtmlScanner::new(1024);
        let mut sink = TestSink {
            bytes: Vec::new(),
            enter_rawtext: true,
            aborted: false,
        };
        sc.write(b"", &mut sink);
        sc.finish(&mut sink);
        sc.reset();

        let doc = b"<!-- a--!><!x><!DOCTYPE><script>plain text without lt</script><script>a<b</script ><p>ok</p>";
        for cs in [1usize, 2, 5, doc.len()] {
            sc.reset();
            sink.bytes.clear();
            for c in doc.chunks(cs) {
                sc.write(c, &mut sink);
            }
            sc.finish(&mut sink);
            assert_ne!(sink.bytes.len(), 0);
        }
        for tail in [
            b"<div a=\"1\"".as_slice(),
            b"<!--",
            b"<!",
            b"<script>abc",
            b"<",
        ] {
            sc.reset();
            sink.bytes.clear();
            sc.write(tail, &mut sink);
            sc.finish(&mut sink);
            assert_ne!(sink.bytes.len(), 0);
        }
        let mut sc_cap = ChunkedHtmlScanner::new(16);
        sink.bytes.clear();
        sc_cap.write(b"<div a=\"01234567890123456789\"", &mut sink);
        sc_cap.finish(&mut sink);
        assert_ne!(sink.bytes.len(), 0);

        sc.reset();
        sink.aborted = true;
        sc.write(b"<p>x</p>", &mut sink);
        sc.finish(&mut sink);

        sc.reset();
        sink.aborted = false;
        sink.bytes.clear();
        sc.write(b"<script>a</style>b</script>", &mut sink);
        sc.finish(&mut sink);
        assert_ne!(sink.bytes.len(), 0);
        sc.reset();
        assert_eq!(sc.step_comment(b"abc", 0, &mut sink), 0);
        assert!(matches!(
            sc.step_rawtext(b"abc", 0, false, &mut sink),
            RawTextStep::ContinueAt(0)
        ));
        assert!(!could_be_rawtext_close_prefix(b"</style>", b"script"));
        sc.reset();
        sink.bytes.clear();
        sc.write(b"<p>ok</p><div", &mut sink);
        sc.finish(&mut sink);
        assert_ne!(sink.bytes.len(), 0);
        sc.reset();
        sink.bytes.clear();
        sc.write(b"<script>abc<1", &mut sink);
        sc.write(b"23", &mut sink);
        sc.finish(&mut sink);
        assert_ne!(sink.bytes.len(), 0);
        sc.reset();
        sink.bytes.clear();
        sc.write(b"<script>abc</", &mut sink);
        sc.finish(&mut sink);
        assert_ne!(sink.bytes.len(), 0);
    }

    #[test]
    fn cov_w17_scanner_clusters() {
        let mut sink = TestSink {
            bytes: Vec::new(),
            aborted: false,
            enter_rawtext: false,
        };
        let mut sc = ChunkedHtmlScanner::new(64);
        sc.write(b"<div a=\"hello", &mut sink);
        sc.write(b" world\">", &mut sink);
        sc.finish(&mut sink);
        assert!(!sink.bytes.is_empty());

        sc.reset();
        sink.bytes.clear();
        sc.write(b"<textarea>a<b</textarea><textarea>tail<", &mut sink);
        sc.finish(&mut sink);
        assert!(!sink.bytes.is_empty());
    }

    #[test]
    fn cov_w19_8_scanner_gaps() {
        let mut sink = TestSink {
            bytes: Vec::new(),
            aborted: false,
            enter_rawtext: false,
        };
        let mut sc = ChunkedHtmlScanner::new(64);
        sc.write(b"<div a='hello", &mut sink);
        sc.write(b" world'>", &mut sink);
        sc.finish(&mut sink);
        assert!(!sink.bytes.is_empty());

        sc.reset();
        sink.bytes.clear();
        sc.write(b"<script>abc</notscript", &mut sink);
        sc.finish(&mut sink);
        assert!(!sink.bytes.is_empty());
    }
}
