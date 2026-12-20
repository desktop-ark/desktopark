// ============================================================================
// Guacamole protocol parser/serializer
//
// The Guacamole protocol is a simple length-prefixed, comma-separated,
// semicolon-terminated text format:
//
//     <len>.<value>,<len>.<value>,...;
//
// Length is the number of UTF-16 code units (NOT bytes, NOT runes) in the
// value — Java/JS string length. We use utf16.RuneCountInString which counts
// 16-bit code units via surrogate pair expansion.
//
// Values are opaque strings (no internal escaping); the length prefix is
// the only delimiter. A complete instruction ends with ';'.
// ============================================================================

package main

import (
	"bufio"
	"fmt"
	"io"
	"strconv"
	"strings"
	"unicode/utf8"
)

// codepointLen returns the number of UTF-16 code units in a string, which is
// what the Guacamole length prefix uses.
func codepointLen(s string) int {
	n := 0
	for _, r := range s {
		if r < 0x10000 {
			n++
		} else {
			n += 2 // surrogate pair
		}
	}
	return n
}

// formatInstruction builds a single Guacamole instruction from its arguments.
// Example: formatInstruction("size", "1920", "1080", "96") →
//
//	"4.size,4.1920,4.1080,2.96;"
func formatInstruction(args ...string) string {
	var sb strings.Builder
	for i, a := range args {
		if i > 0 {
			sb.WriteByte(',')
		}
		sb.WriteString(strconv.Itoa(codepointLen(a)))
		sb.WriteByte('.')
		sb.WriteString(a)
	}
	sb.WriteByte(';')
	return sb.String()
}

// instructionReader reads one Guacamole instruction at a time from a stream.
// It's buffered and tolerant of partial reads. Not safe for concurrent use.
type instructionReader struct {
	br *bufio.Reader
}

func newInstructionReader(r io.Reader) *instructionReader {
	return &instructionReader{br: bufio.NewReaderSize(r, 128*1024)}
}

// readInstruction reads one full instruction and returns the parsed args.
// Returns the raw bytes too so callers that just want to forward can reuse
// them without re-serializing.
func (ir *instructionReader) readInstruction() (args []string, raw []byte, err error) {
	var rawBuf []byte
	for {
		// Read the length prefix (decimal digits, then '.').
		lenStr, lerr := ir.readLenPrefix(&rawBuf)
		if lerr != nil {
			return nil, nil, lerr
		}
		n, perr := strconv.Atoi(lenStr)
		if perr != nil || n < 0 {
			return nil, nil, fmt.Errorf("invalid length prefix: %q", lenStr)
		}

		// Read exactly n UTF-16 code units. The tricky bit: n is UTF-16
		// code units, but we read bytes. We read runes until their total
		// code-unit count hits n.
		val, verr := ir.readValue(n, &rawBuf)
		if verr != nil {
			return nil, nil, verr
		}
		args = append(args, val)

		// Next byte tells us whether we're at end of instruction or next arg.
		sep, serr := ir.br.ReadByte()
		if serr != nil {
			return nil, nil, serr
		}
		rawBuf = append(rawBuf, sep)
		switch sep {
		case ',':
			continue
		case ';':
			return args, rawBuf, nil
		default:
			return nil, nil, fmt.Errorf("unexpected separator: %q", sep)
		}
	}
}

func (ir *instructionReader) readLenPrefix(rawBuf *[]byte) (string, error) {
	var sb strings.Builder
	for {
		b, err := ir.br.ReadByte()
		if err != nil {
			return "", err
		}
		*rawBuf = append(*rawBuf, b)
		if b == '.' {
			return sb.String(), nil
		}
		if b < '0' || b > '9' {
			return "", fmt.Errorf("non-digit in length prefix: %q", b)
		}
		sb.WriteByte(b)
		if sb.Len() > 10 {
			return "", fmt.Errorf("length prefix too long")
		}
	}
}

// readValue reads exactly `codeUnits` UTF-16 code units worth of data from
// the buffered reader. The bytes are also appended to rawBuf so callers that
// forward can reuse them without re-serializing.
//
// Fast path: Guacamole data is almost entirely ASCII (base64 image tiles,
// numbers, keywords). For ASCII, UTF-16 code units == bytes, so we can bulk-
// read without per-rune allocation. Falls back to rune-by-rune only when
// non-ASCII is detected.
func (ir *instructionReader) readValue(codeUnits int, rawBuf *[]byte) (string, error) {
	if codeUnits == 0 {
		return "", nil
	}

	// Fast path: try to peek and verify ASCII.
	if peeked, perr := ir.br.Peek(codeUnits); perr == nil {
		allASCII := true
		for _, b := range peeked {
			if b >= 0x80 {
				allASCII = false
				break
			}
		}
		if allASCII {
			*rawBuf = append(*rawBuf, peeked...)
			s := string(peeked)
			ir.br.Discard(codeUnits)
			return s, nil
		}
	}

	// Slow path: rune-by-rune for non-ASCII or when Peek can't satisfy.
	// Uses stack-allocated tmp instead of heap alloc per rune.
	var sb strings.Builder
	remaining := codeUnits
	for remaining > 0 {
		r, _, err := ir.br.ReadRune()
		if err != nil {
			return "", err
		}
		var tmp [utf8.UTFMax]byte
		n := utf8.EncodeRune(tmp[:], r)
		*rawBuf = append(*rawBuf, tmp[:n]...)

		if r < 0x10000 {
			remaining--
		} else {
			remaining -= 2
		}
		if remaining < 0 {
			return "", fmt.Errorf("value overran declared length")
		}
		sb.WriteRune(r)
	}
	return sb.String(), nil
}
