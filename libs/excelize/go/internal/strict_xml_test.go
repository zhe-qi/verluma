package internal

import (
	"encoding/xml"
	"io"
	"reflect"
	"strings"
	"testing"
	"testing/iotest"
)

func TestStrictXMLInvalid(t *testing.T) {
	for _, doc := range []string{
		"", " \n", "<!--x-->", "<a/><b/>", "x<a/>", "<a/>x", "&#32;<a/>", "<a/>&#32;", "<![CDATA[ ]]><a/>", "<a/><![CDATA[]]>",
		"<!DOCTYPE a><a/>", "<a><!ENTITY x 'y'></a>", "<a><!-[CDATA[]]></a>", "<a>]]></a>", "<a><!--a--b--></a>", "<a><!---></a>", "<a><![CDATA[x</a>",
		"<a>", "<a></b>", "<a / >", "<a a='1'b='2'/>", "<a a='<'/>", "<a a='1' a='2'/>",
		"<a xmlns:p='u' xmlns:q='u' p:x='' q:x=''/>", "<a xmlns:p='u' xmlns:p='v'/>", "<a xmlns='u' xmlns='v'/>",
		"<p:a/>", "<a p:z=''/>", "<a><b xmlns:p='u'/><p:c/></a>", "<a xmlns:p=''/>", "<a xmlns:p='\uFEFF'/>", "<a xmlns:xml='bad'/>",
		"<a xmlns:xmlns='u'/>", "<xmlns:a/>", "<a xmlns='" + xmlURI + "'/>", "<a xmlns:p='" + xmlnsURI + "'/>",
		"<a xmlns:p='u' xmlns:q='u'><p:x></q:x></a>", "<:a/>", "<a:/>", "<p:1 xmlns:p='u'/>", "<p:x:y xmlns:p='u'/>",
		"<a>\xff</a>", "<!--\xff--><a/>", "<?pi \x00?><a/>", "<a x='\xed\xa0\x80'/>", "<a>\uffff</a>", "<a>&amp</a>", "<a>&ampos;</a>", "<a>&#xD800;</a>", "<a>&#0;</a>", "<a>&#1114112;</a>", "<a>&unknown;</a>",
		"<?xml?><a/>", "<?XML version='1.0'?><a/>", " <?xml version='1.0'?><a/>", "<a><?xml version='1.0'?></a>",
		"<?xml encoding='UTF-8'?><a/>", "<?xml version='2.0'?><a/>", "<?xml version='1.0'standalone='yes'?><a/>",
		"<?xml version='1.0' standalone='true'?><a/>", "<?xml version='1.0' encoding='1'?><a/>", "<?p:x?><a/>", "<?p!x?><a/>",
	} {
		err := strictXML(iotest.OneByteReader(strings.NewReader(doc)), func(xml.Token) error { return nil })
		if !reflect.DeepEqual(err, reject("XML_INVALID")) {
			t.Errorf("%q 返回 %v", doc, err)
		}
	}
}

func TestStrictXMLTokens(t *testing.T) {
	doc := "\uFEFF<?xml version = '1.0' encoding=\"UTF-8\" standalone='yes'?>\n<!--说明--><?pi?>" +
		`<表 p:id="1" xmlns:p="u" xmlns="d" id="2" xml:lang="zh"><p:x xmlns:p="v"/><p:x xmlns=""/><子/>` +
		"a\r\nb&amp;&lt;&gt;&quot;&apos;&#xD;&#20013;<![CDATA[<x>&]]]]></表>\n"
	var names []string
	var text strings.Builder
	err := strictXML(iotest.OneByteReader(strings.NewReader(doc)), func(token xml.Token) error {
		switch v := token.(type) {
		case xml.StartElement:
			names = append(names, v.Name.Space+"."+v.Name.Local)
			if v.Name.Local == "表" {
				for i, want := range []xml.Name{
					{Space: "u", Local: "id"}, {Space: xmlnsURI, Local: "p"}, {Local: "xmlns"}, {Local: "id"}, {Space: xmlURI, Local: "lang"},
				} {
					if v.Attr[i].Name != want {
						t.Errorf("属性 %d 为 %v", i, v.Attr[i])
					}
				}
			}
		case xml.EndElement:
			names = append(names, "/"+v.Name.Space+"."+v.Name.Local)
		case xml.CharData:
			text.Write(v)
		default:
			t.Fatalf("意外事件 %T", token)
		}
		return nil
	})
	if err != nil || strings.Join(names, " ") != "d.表 v.x /v.x u.x /u.x d.子 /d.子 /d.表" || text.String() != "a\nb&<>\"'\r中<x>&]]" {
		t.Fatalf("%v %v %q", err, names, text.String())
	}
}

func TestStrictXMLStreaming(t *testing.T) {
	body := strings.Repeat("文本]", 25000)
	var got strings.Builder
	err := strictXML(strings.NewReader("<a>"+body+"<![CDATA["+body+"]]></a>"), func(token xml.Token) error {
		if b, ok := token.(xml.CharData); ok {
			if len(b) > 16400 {
				t.Fatal("正文未分块")
			}
			got.Write(b)
		}
		return nil
	})
	if err != nil || got.String() != body+body {
		t.Fatalf("分块错误 %v，收到 %d 字节", err, got.Len())
	}
	for _, code := range []string{"UNZIP_SIZE", "IO_ERROR"} {
		fault := &failure{Code: code}
		for _, prefix := range []string{"<a/>", "<a x='", "<a>\r", "<a><!--", "<a>\xe4"} {
			if e := strictXML(io.MultiReader(strings.NewReader(prefix), iotest.ErrReader(fault)), func(xml.Token) error { return nil }); e != fault {
				t.Errorf("读取错误被覆盖 %v", e)
			}
		}
		if e := strictXML(strings.NewReader("<a/>"), func(xml.Token) error { return fault }); e != fault {
			t.Errorf("回调错误被覆盖 %v", e)
		}
	}
}

func TestStrictXMLLimits(t *testing.T) {
	for _, doc := range []string{
		strings.Repeat("<a>", maxXMLDepth+1) + strings.Repeat("</a>", maxXMLDepth+1),
		"<a x='" + strings.Repeat("x", maxXMLTag+1) + "'/>",
	} {
		if err := strictXML(strings.NewReader(doc), func(xml.Token) error { return nil }); err == nil {
			t.Fatal("未限制 XML 结构大小")
		}
	}
}
