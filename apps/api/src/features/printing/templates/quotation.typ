#let d = json("data.json")
#set document(title: "产品报价单 " + d.number)
#set text(font: "Noto Sans CJK SC", lang: "zh", size: 10pt)
#set par(leading: 5pt)
#set table.cell(breakable: false)
#let muted = rgb("506676")
#let ink = rgb("143248")
#let green = rgb("046c60")
#let border = rgb("c2d1d9")
#let pale = rgb("ebf5f3")
#let styles = (traditional: "传统企业版", modern: "现代企业版", trade: "国际贸易版")
#for preset in d.presets {
  let traditional = preset.theme == "traditional"
  let modern = preset.theme == "modern"
  let bilingual = preset.language == "bilingual"
  let tone = if traditional { black } else if modern { green } else { ink }
  let label(zh, en) = if bilingual [#zh #linebreak() #text(size: 8pt, en)] else [#zh]
  let unit = if bilingual { "件 / pc" } else { "件" }
  let tax = if d.taxIncluded { "含税合计" } else { "未税合计" }
  let total = if bilingual { if d.taxIncluded { "Total incl. tax" } else { "Total excl. tax" } } else { "" }
  set text(fill: if traditional { black } else { ink })
  set page(paper: preset.paper, margin: (x: 15mm, top: 16mm, bottom: 21mm),
    footer: context block(width: 100%, stroke: (top: .55pt + tone), inset: (top: 6pt))[
      #text(size: 8.5pt, fill: tone)[#styles.at(preset.theme)　 /　模拟报价 #h(1fr) #d.number　 /　#counter(page).display("1 / 1", both: true)]
    ])
  if traditional [
    #align(center)[
      #text(size: 14pt, d.seller)
      #v(5pt)
      #text(size: 23pt, tracking: .3em)[产品报价单]
    ]
    #line(length: 100%, stroke: 1pt)
    #grid(columns: (1fr, 78mm), row-gutter: 12pt,
      [客户单位　#d.customer], [报价编号　#d.number],
      [报价日期　#d.issued], [有效期至　#d.valid],
      [交货地点　客户指定仓库], [报价币种　#d.currency])
  ] else if modern [
    #grid(columns: (1fr, 25mm), align: horizon, [
      #text(size: 12pt, fill: green, d.seller)
      #v(8pt)
      #text(size: 24pt)[产品报价单] #h(8pt) #text(fill: muted, d.number)
    ], image("assets/qr.svg", width: 25mm, alt: d.number))
    #v(4pt)
    #block(width: 100%, radius: 4pt, fill: pale, inset: 13pt)[
      #grid(columns: (1.4fr, 1fr, 1fr), row-gutter: 7pt,
        ..("报价客户", "报价日期", "有效期至").map(s => text(size: 9pt, fill: muted, s)),
        d.customer, d.issued, text(fill: green, d.valid))
    ]
  ] else [
    #grid(columns: (1fr, 66mm), align: horizon,
      text(size: 20pt)[产品报价单 #if bilingual [\/ Quotation]],
      align(center)[#image("assets/barcode.svg", width: 66mm, alt: d.number) #linebreak() #text(size: 9pt, d.number)])
    #line(length: 100%, stroke: 1pt + ink)
    #grid(columns: (1fr, 1fr), gutter: 8mm, [
      #text(fill: muted, size: 9pt)[报价方 #if bilingual [\/ Supplier]] #linebreak()
      #label(d.seller, d.supplierEnglish)
    ], [
      #text(fill: muted, size: 9pt)[客户 #if bilingual [\/ Customer]] #linebreak()
      #label(d.customer, d.customerEnglish)
    ])
    #v(6pt)
    #text(size: 9pt)[报价日期 #if bilingual [\/ Issued]　#d.issued #h(1fr) 有效期至 #if bilingual [\/ Valid until]　#d.valid #h(1fr) 币种 #if bilingual [\/ Currency]　#d.currency]
  ]
  v(6pt)
  let row(i, r) = (str(i + 1), label(r.name, r.english), r.model, unit, str(r.qty), r.price, r.amount)
  let terms = (
    ("交付", "Delivery", "订单确认后 15 天内送至客户指定仓库，含国内普通运费。",
      "Delivery to the buyer’s warehouse within 15 days of order confirmation. Domestic freight included."),
    ("付款", "Payment", "验收后 30 天内银行转账。", "Bank transfer within 30 days of acceptance."),
    ("有效期", "Validity", "有效期内以双方确认的订单数量为准，逾期请重新询价。",
      "Quantities subject to confirmation. Please request a new quote after expiry."),
  )
  let summary = block(width: 100%, inset: (y: 10pt, x: if traditional { 8pt } else { 0pt }))[
    #if d.discount != none [
      #align(right)[折扣 #if bilingual [\/ Discount]　− #d.currency #d.discount]
    ]
    #block(width: 100%, inset: if traditional { 7pt } else { 0pt }, stroke: if traditional { .5pt } else { none })[
      #if d.upper != none [#text(size: 9pt, d.upper)] #h(1fr)
      #tax #total　#text(size: if traditional { 12pt } else { 15pt }, fill: tone)[#d.currency #d.total]
    ]
    #v(9pt)
    #block(width: 100%, stroke: if traditional { .5pt } else { none }, inset: if traditional { 10pt } else { 0pt })[
      #grid(columns: (28mm, 1fr), row-gutter: if bilingual { 8pt } else { 12pt },
        ..terms.map(((title, en, desc, translation)) =>
          (text(fill: tone, label(title, en)), label(desc, translation))).flatten())
    ]
    #v(if bilingual { 14mm } else { 22mm })
    #grid(columns: (1fr,) * 3, gutter: 9mm,
      ..(("制单与复核", "Prepared by"), ("报价方签章", "Authorized by"), ("客户确认及日期", "Accepted by")).map(pair =>
        block(width: 100%, inset: (top: 5pt), stroke: (top: .5pt + if traditional { black } else { border }), label(..pair))))
  ]
  let headings = (("序号", "No."), ("品名", "Description"), ("规格", "Model"), ("单位", "Unit"), ("数量", "Qty"), ("单价", "Unit price"), ("金额", "Amount"))
  set text(size: 9.5pt)
  table(
    columns: (12mm, 1fr, 24mm, 17mm, 14mm, 24mm, 28mm),
    align: (x, _) => (center, left, left, center, right, right, right).at(x) + horizon,
    inset: (x: 4pt, y: if bilingual { 7pt } else if modern { 12pt } else { 10pt }),
    fill: (_, y) => if y == 0 and not traditional { tone } else if modern and calc.even(y) { rgb("f3f8f9") },
    stroke: if traditional { .5pt } else { (x: none, y: .4pt + border) },
    table.header(..headings.map(pair => text(fill: if traditional { black } else { white }, label(..pair)))),
    ..d.rows.slice(0, -1).enumerate().map(pair => row(..pair)).flatten(),
    table.footer(repeat: false, ..row(d.rows.len() - 1, d.rows.last()),
      table.cell(colspan: 7, align: left, inset: 0pt, stroke: (top: .5pt + tone), fill: white, summary)),
  )
}
