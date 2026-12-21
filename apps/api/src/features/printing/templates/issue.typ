#let d = json("data.json")
#let priced = "total" in d
#let ink = rgb("202e3a")
#let blue = rgb("23587e")
#let rule = rgb("aebeca")
#let pale = rgb("edf4fa")
#let money(cents) = str(calc.quo(cents, 100)) + "." + str(100 + calc.rem(cents, 100)).slice(1)
#set document(title: "销售出库单 " + d.number)
#set text(font: "Noto Sans CJK SC", lang: "zh", size: 9pt, fill: ink)
#set par(leading: 4pt)
#set page(paper: "a4", margin: (x: 14mm, top: 20mm, bottom: 19mm),
  header: text(fill: blue)[#d.seller #h(1fr) 销售出库　 /　#d.number],
  footer: context text(size: 8pt)[模拟数据　 /　#if priced [计价联　金额单位为人民币元] else [仓库联] #h(1fr) #counter(page).display("1 / 1", both: true)])
#block(width: 100%, stroke: (top: 1pt + blue), inset: (top: 8pt))[
  #text(size: 21pt)[销售出库单] #h(1fr) #text(size: 12pt, fill: blue)[#if priced [计价联] else [仓库联]]
]
#v(4pt)
#grid(columns: (1fr, 70mm), row-gutter: 9pt,
  [收货单位　#d.customer], [来源订单　#d.source],
  [发货仓库　#d.warehouse], [出库日期　#d.date])
#v(7pt)
#let columns = (16mm, 1fr, 22mm, 22mm, 12mm, 12mm, 12mm) + if priced { (19mm, 21mm) } else { () }
#let heads = ("编码", "品名", "规格", "库位 / 批次", "单位", "应发", "实发") + if priced { ("单价", "金额") } else { () }
#let row(r) = (r.id, r.name, r.model, [#r.location / #r.lot], r.unit, str(r.ordered), str(r.qty)) + if priced {
  (money(r.price), money(r.amount))
} else { () }
#let summary = block(width: 100%, inset: 8pt)[
  #set text(size: 10pt)
  实发合计　#d.quantities #h(1fr) 共 #d.rows.len() 行
  #if priced [
    #v(6pt)
    #d.upper #h(1fr) 价税合计　CNY #money(d.total)
  ]
  #v(9pt)
  #text(fill: blue)[交接备注]　#d.note
  #v(14mm)
  #grid(columns: (1fr,) * 4, gutter: 8mm, ..("制单", "复核", "仓管", "收货确认及日期").map(label =>
    block(width: 100%, stroke: (top: .5pt + rule), inset: (top: 6pt), label)))
]
#set table.cell(breakable: false)
// 表尾只在末页出现，并把最后一行、实发合计和签收位作为一个整体排版。
#table(
  columns: columns, align: (x, _) => (if x < 4 { left } else if x == 4 { center } else { right }) + horizon,
  stroke: .45pt + rule, inset: (x: 3pt, y: 8pt),
  fill: (_, y) => if y == 0 { blue } else if calc.even(y) { pale },
  table.header(..heads.map(h => text(fill: white, h))),
  ..d.rows.slice(0, -1).map(row).flatten(),
  table.footer(repeat: false, ..row(d.rows.last()),
    table.cell(colspan: columns.len(), inset: 0pt, fill: white, stroke: (top: .6pt + rule), summary)),
)
