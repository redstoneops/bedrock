// Newline-delimited JSON over UTF-8, one Decoder per stream.
// push(Buffer) returns an array of complete records immediately. A chunk may
// split any byte sequence. Support LF, CRLF and whitespace-only lines.
// end() returns any last unterminated record. Blank lines yield no record.
// On malformed JSON throw SyntaxError with a 1-based numeric lineNumber
// counting all physical lines, including blank lines. Stop using that decoder.
// Every JSON value, including null, is valid. Input bytes are valid UTF-8.
class Decoder {
  push(chunk) {
    return chunk.toString('utf8').split('\n').filter(line => line.trim()).map(line => JSON.parse(line));
  }
  end() { return []; }
}

module.exports = Decoder;
