package internal

import (
	"bufio"
	"encoding/xml"
	"io"
	"regexp"
	"strings"
	"unicode"
	"unicode/utf8"
	"unique"
)

const (
	xmlURI   = "http://www.w3.org/XML/1998/namespace"
	xmlnsURI = "http://www.w3.org/2000/xmlns/"
	// 独立限制单个标签和嵌套栈的内存放大，正文和 CDATA 分块交付。
	maxXMLTag   = 1 << 20
	maxXMLDepth = 1024
	maxXMLAttrs = 1 << 14
)

// 只在声明时散列 URI，避免每个前缀属性都重复散列长 URI。
type xmlNamespace struct {
	uri string
	id  unique.Handle[string]
}

func bindXML(uri string) xmlNamespace {
	if uri == "" {
		return xmlNamespace{}
	}
	return xmlNamespace{uri, unique.Make(uri)}
}

type xmlBinding struct {
	prefix   string
	previous xmlNamespace
}

// ReadRune 遇到被读取错误截断的多字节字符时会先返回 RuneError。
type xmlSource struct {
	io.Reader
	fault error
}

func (s *xmlSource) Read(b []byte) (int, error) {
	n, err := s.Reader.Read(b)
	if err != nil && err != io.EOF {
		s.fault = err
	}
	return n, err
}

type xmlFrame struct {
	raw  xml.Name
	name xml.Name
	undo []xmlBinding
}

type xmlStream struct {
	in            *bufio.Reader
	visit         func(xml.Token) error
	ch            rune
	err           error
	ns            map[string]xmlNamespace
	stack         []xmlFrame
	text          []byte
	pos, tagStart int64
	v11, afterCR  bool
}

// strictXML 在解码前区分根外引用、CDATA 和属性分隔符，避免 encoding/xml
// 将这些信息折叠后无法检查。回调中的 CharData 仅在本次调用期间有效。
func strictXML(data io.Reader, visit func(xml.Token) error) error {
	source := xmlSource{Reader: data}
	p := xmlStream{in: bufio.NewReader(&source), visit: visit, ns: map[string]xmlNamespace{"xml": bindXML(xmlURI)}}
	err := p.parse()
	if source.fault != nil {
		return source.fault
	}
	return err
}

func (p *xmlStream) parse() error {
	p.next()
	p.take('\uFEFF')
	first, root := true, false
	for p.ch >= 0 && p.err == nil {
		if len(p.stack) == 0 && p.space() {
			first = false
			continue
		}
		if !p.take('<') {
			if len(p.stack) == 0 || !p.content(false) {
				break
			}
			continue
		}
		p.tagStart = p.pos
		var ok bool
		switch {
		case p.take('?'):
			ok = p.instruction(first)
		case p.take('!'):
			if p.ch == '-' {
				ok = p.literal("--") && p.skipUntil('-', '-') && p.take('>')
			} else {
				ok = len(p.stack) > 0 && p.literal("[CDATA[") && p.content(true)
			}
		case p.take('/'):
			ok = len(p.stack) > 0 && p.closeTag()
		default:
			ok = (!root || len(p.stack) > 0) && p.openTag()
			root = true
		}
		first = false
		if !ok {
			return p.invalid()
		}
	}
	if p.err != nil || p.ch >= 0 || !root || len(p.stack) != 0 {
		return p.invalid()
	}
	return nil
}

func (p *xmlStream) invalid() error {
	if p.err != nil {
		return p.err
	}
	return reject("XML_INVALID")
}

func (p *xmlStream) next() {
	r, n, err := p.in.ReadRune()
	p.pos += int64(n)
	if p.afterCR && (r == '\n' || p.v11 && r == 0x85) {
		r, n, err = p.in.ReadRune()
		p.pos += int64(n)
	}
	p.afterCR = r == '\r'
	if err != nil {
		p.ch = -1
		if err != io.EOF {
			p.err = err
		}
		return
	}
	if r == utf8.RuneError && n == 1 || r < 32 && r != '\t' && r != '\n' && r != '\r' || r == 0xfffe || r == 0xffff ||
		p.v11 && (r >= 0x7f && r <= 0x9f && r != 0x85) {
		p.ch = -1
		p.err = reject("XML_INVALID")
		return
	}
	if p.afterCR || p.v11 && (r == 0x85 || r == 0x2028) {
		r = '\n'
	}
	p.ch = r
}

func (p *xmlStream) take(r rune) bool {
	if p.ch != r {
		return false
	}
	p.next()
	return true
}

func (p *xmlStream) literal(s string) bool {
	for _, r := range s {
		if !p.take(r) {
			return false
		}
	}
	return true
}

func (p *xmlStream) space() bool {
	found := false
	for p.ch == ' ' || p.ch == '\n' || p.ch == '\t' {
		found = true
		p.next()
	}
	return found
}

func (p *xmlStream) skipUntil(a, b rune) bool {
	var prev rune
	for p.ch >= 0 {
		r := p.ch
		p.next()
		if prev == a && r == b {
			return true
		}
		prev = r
	}
	return false
}

// XML 1.0 第五版的 NCNameStartChar，不依赖运行时 Unicode 分类版本。
func xmlNameStart(r rune) bool {
	return r >= 'a' && r <= 'z' || r >= 'A' && r <= 'Z' || r == '_' ||
		r >= 0xc0 && r <= 0xd6 || r >= 0xd8 && r <= 0xf6 || r >= 0xf8 && r <= 0x2ff ||
		r >= 0x370 && r <= 0x37d || r >= 0x37f && r <= 0x1fff || r >= 0x200c && r <= 0x200d ||
		r >= 0x2070 && r <= 0x218f || r >= 0x2c00 && r <= 0x2fef || r >= 0x3001 && r <= 0xd7ff ||
		r >= 0xf900 && r <= 0xfdcf || r >= 0xfdf0 && r <= 0xfffd || r >= 0x10000 && r <= 0xeffff
}

func (p *xmlStream) ncname() string {
	if !xmlNameStart(p.ch) {
		return ""
	}
	var name strings.Builder
	for {
		if p.pos-p.tagStart > maxXMLTag {
			return ""
		}
		name.WriteRune(p.ch)
		p.next()
		r := p.ch
		if !xmlNameStart(r) && !(r >= '0' && r <= '9' || r == '-' || r == '.' || r == 0xb7 || r >= 0x300 && r <= 0x36f || r >= 0x203f && r <= 0x2040) {
			return name.String()
		}
	}
}

func (p *xmlStream) qname() xml.Name {
	n := xml.Name{Local: p.ncname()}
	if n.Local != "" && p.take(':') {
		n.Space, n.Local = n.Local, p.ncname()
	}
	return n
}

var xmlDeclaration = regexp.MustCompile(`^[ \t\n]+version[ \t\n]*=[ \t\n]*(?:"(1\.[0-9]+)"|'(1\.[0-9]+)')(?:[ \t\n]+encoding[ \t\n]*=[ \t\n]*(?:"[A-Za-z][A-Za-z0-9._-]*"|'[A-Za-z][A-Za-z0-9._-]*'))?(?:[ \t\n]+standalone[ \t\n]*=[ \t\n]*(?:"(?:yes|no)"|'(?:yes|no)'))?[ \t\n]*$`)

func (p *xmlStream) instruction(first bool) bool {
	target := p.ncname()
	if target == "" {
		return false
	}
	if !strings.EqualFold(target, "xml") {
		if p.space() {
			return p.skipUntil('?', '>')
		}
		return p.literal("?>")
	}
	if !first || target != "xml" {
		return false
	}
	var decl strings.Builder
	for p.ch >= 0 && p.ch != '?' && p.pos-p.tagStart <= maxXMLTag {
		decl.WriteRune(p.ch)
		p.next()
	}
	m := xmlDeclaration.FindStringSubmatch(decl.String())
	if m == nil {
		return false
	}
	// 与预检的 TextDecoder 一致，编码声明只校验语法，输入始终按 UTF-8 读取。
	p.v11 = m[1]+m[2] != "1.0"
	return p.literal("?>")
}

func (p *xmlStream) entity() rune {
	if !p.take('#') {
		switch p.ch {
		case 'a':
			p.next()
			if p.ch == 'm' {
				if p.literal("mp;") {
					return '&'
				}
			} else if p.literal("pos;") {
				return '\''
			}
		case 'l':
			if p.literal("lt;") {
				return '<'
			}
		case 'g':
			if p.literal("gt;") {
				return '>'
			}
		case 'q':
			if p.literal("quot;") {
				return '"'
			}
		}
		return -1
	}
	base := rune(10)
	if p.take('x') {
		base = 16
	}
	var v rune
	for p.ch != ';' {
		r := p.ch
		switch {
		case r >= '0' && r <= '9':
			v = v*base + r - '0'
		case base == 16 && r >= 'a' && r <= 'f':
			v = v*base + r - 'a' + 10
		case base == 16 && r >= 'A' && r <= 'F':
			v = v*base + r - 'A' + 10
		default:
			return -1
		}
		if v > utf8.MaxRune {
			return -1
		}
		p.next()
	}
	if v == 0 || !utf8.ValidRune(v) || v == 0xfffe || v == 0xffff || !p.v11 && v < 32 && v != 9 && v != 10 && v != 13 {
		return -1
	}
	p.next()
	return v
}

func (p *xmlStream) emit(t xml.Token) bool {
	if p.err != nil {
		return false
	}
	p.err = p.visit(t)
	return p.err == nil
}

func (p *xmlStream) flush() bool {
	if len(p.text) == 0 {
		return true
	}
	ok := p.emit(xml.CharData(p.text))
	p.text = p.text[:0]
	return ok
}

func (p *xmlStream) content(cdata bool) bool {
	// 暂留最多两个右方括号，跨缓冲区仍能识别结束符。
	pending := 0
	for p.ch >= 0 {
		r := p.ch
		if r == ']' && pending < 2 {
			pending++
			p.next()
			continue
		}
		if r == '>' && pending == 2 {
			return cdata && p.take('>') && p.flush()
		}
		if r == ']' {
			p.text = append(p.text, ']')
			p.next()
		} else {
			for pending > 0 {
				p.text = append(p.text, ']')
				pending--
			}
			if !cdata && r == '<' {
				return p.flush()
			}
			p.next()
			if !cdata && r == '&' {
				r = p.entity()
				if r < 0 {
					return false
				}
			}
			p.text = utf8.AppendRune(p.text, r)
		}
		if len(p.text) >= 16384 && !p.flush() {
			return false
		}
	}
	return false
}

func (p *xmlStream) attribute() (xml.Attr, bool) {
	a := xml.Attr{Name: p.qname()}
	p.space()
	if a.Name.Local == "" || !p.take('=') {
		return a, false
	}
	p.space()
	quote := p.ch
	if quote != '"' && quote != '\'' {
		return a, false
	}
	p.next()
	var value strings.Builder
	for p.ch != quote {
		if p.ch < 0 || p.ch == '<' || p.pos-p.tagStart > maxXMLTag {
			return a, false
		}
		r := p.ch
		p.next()
		switch r {
		case '&':
			r = p.entity()
			if r < 0 {
				return a, false
			}
		case '\n', '\t':
			r = ' '
		}
		value.WriteRune(r)
	}
	p.next()
	a.Value = value.String()
	return a, true
}

func (p *xmlStream) openTag() bool {
	f := xmlFrame{raw: p.qname()}
	if f.raw.Local == "" || f.raw.Space == "xmlns" || len(p.stack) >= maxXMLDepth {
		return false
	}
	var attrs []xml.Attr
	for p.space() && p.ch != '/' && p.ch != '>' {
		if len(attrs) >= maxXMLAttrs {
			return false
		}
		a, ok := p.attribute()
		if !ok {
			return false
		}
		attrs = append(attrs, a)
		if a.Name.Space == "xmlns" || a.Name == (xml.Name{Local: "xmlns"}) {
			prefix := a.Name.Local
			if a.Name.Space == "" {
				prefix = ""
			}
			// saxes 对命名空间 URI 使用 JavaScript trim。
			uri := strings.TrimFunc(a.Value, func(r rune) bool { return r == '\uFEFF' || r != 0x85 && unicode.IsSpace(r) })
			if prefix == "xmlns" || uri == xmlnsURI || (prefix == "xml") != (uri == xmlURI) || prefix != "" && uri == "" && !p.v11 {
				return false
			}
			f.undo = append(f.undo, xmlBinding{prefix, p.ns[prefix]})
			p.ns[prefix] = bindXML(uri)
		}
	}
	empty := p.take('/')
	if p.pos-p.tagStart > maxXMLTag || !p.take('>') {
		return false
	}
	f.name = xml.Name{Space: p.ns[f.raw.Space].uri, Local: f.raw.Local}
	if f.raw.Space != "" && f.name.Space == "" {
		return false
	}
	// 所有声明都对本标签生效。缺省命名空间只用于元素。
	type attrKey struct {
		ns    unique.Handle[string]
		local string
	}
	seen := make(map[attrKey]bool)
	for i := range attrs {
		name := &attrs[i].Name
		key := attrKey{local: name.Local}
		if name.Space == "xmlns" {
			// 声明使用保留的完整 URI，避免与普通前缀绑定的字面 URI "xmlns" 混淆。
			name.Space = xmlnsURI
			key.ns = unique.Make(xmlnsURI)
		} else if name.Space != "" {
			ns := p.ns[name.Space]
			if ns.uri == "" {
				return false
			}
			name.Space = ns.uri
			key.ns = ns.id
		}
		if seen[key] {
			return false
		}
		seen[key] = true
	}
	p.stack = append(p.stack, f)
	return p.emit(xml.StartElement{Name: f.name, Attr: attrs}) && (!empty || p.pop())
}

func (p *xmlStream) closeTag() bool {
	if p.qname() != p.stack[len(p.stack)-1].raw {
		return false
	}
	p.space()
	return p.take('>') && p.pop()
}

func (p *xmlStream) pop() bool {
	i := len(p.stack) - 1
	f := p.stack[i]
	p.stack[i] = xmlFrame{}
	p.stack = p.stack[:i]
	for _, b := range f.undo {
		if b.previous.uri == "" {
			delete(p.ns, b.prefix)
		} else {
			p.ns[b.prefix] = b.previous
		}
	}
	return p.emit(xml.EndElement{Name: f.name})
}
