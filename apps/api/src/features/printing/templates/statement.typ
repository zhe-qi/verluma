#let d = json("data.json")
#let navy = rgb("15384c")
#let teal = rgb("07695f")
#let border = rgb("cbdadf")
#let pale = rgb("e8f3f1")
#let money(cents) = {
  let n = calc.abs(cents)
  (if cents < 0 { "-" } else { "" }) + str(calc.quo(n, 100)) + "." + str(100 + calc.rem(n, 100)).slice(1)
}
#set document(title: "客户对账单 " + d.number)
#set text(font: "Noto Sans CJK SC", size: 9pt, lang: "zh", fill: navy)
#set par(leading: 4pt)
#set page(paper: "a4", margin: (x: 15mm, top: 20mm, bottom: 19mm),
  header: text(fill: teal)[#d.seller #h(1fr) 客户对账单　 /　#d.number],
  footer: context text(size: 8pt)[模拟数据　 /　人民币元　 /　收款与退货记负数 #h(1fr) #counter(page).display("1 / 1", both: true)])
#text(size: 20pt)[客户对账单] #h(1fr) #text(size: 11pt)[账期　#d.period]
#v(7pt)
#d.customer #h(1fr) 期初应收　#money(d.opening)
#v(5pt)
// 表头记下本页开始时的累计值。表尾读取排入本页后的状态，不能用余额判定是否结束。
#let progress = state("progress", (count: 0, cents: d.opening))
#let brought = state("brought", d.opening)
#let cols = (24mm, 21mm, 15mm, 1fr, 21mm, 25mm)
#let aligns = (left, left, left, left, left, right)
#let pad = (x: 4pt, y: 6pt)
#let row(r) = (
  r.date, r.code, r.kind, r.name, r.model,
  [#progress.update(p => (count: p.count + 1, cents: p.cents + r.delta))#money(r.delta)],
)
#let subtotal(p) = block(width: 100%, fill: pale, inset: 7pt)[
  本页小计　#context money(p.cents - brought.get()) #h(1fr)
  #if p.count == d.rows.len() [期末应收　#money(p.cents)] else [过次页　#money(p.cents)]
]
// 最后一项带着核对与签字区换页。表格无需为每一页都预留签字高度。
#let last = block(width: 100%, breakable: false)[
  #grid(columns: cols, align: aligns, inset: pad, ..row(d.rows.last()))
  #context {
    let p = progress.get()
    assert(p.count == d.rows.len() and p.cents == d.closing)
    subtotal(p)
  }
  #v(7pt)
  共 #d.rows.len() 笔 #h(1fr) 本期发生额合计　#money(d.total)
  #v(9pt)
  请核对账期、退货及收款记录。如有差异，请注明业务单号与差额。
  #v(13mm)
  #grid(columns: (1fr,) * 3, gutter: 10mm, ..("财务复核", "客户确认盖章", "日期").map(label =>
    block(width: 100%, stroke: (top: .5pt + border), inset: (top: 5pt, bottom: 8pt), label)))
]
#set table.cell(breakable: false)
#table(
  columns: cols, align: aligns, inset: pad, stroke: (x: none, y: .4pt + border),
  fill: (_, y) => if y == 0 { navy } else if calc.even(y) { rgb("f5f8fa") },
  table.header(
    ..("业务日期", "业务单号", "类型", "摘要", "规格", "发生额").map(h => text(fill: white, h)),
    table.cell(colspan: 6, inset: 0pt, context {
      let p = progress.get()
      brought.update(p.cents)
      if p.count > 0 { block(width: 100%, fill: pale, inset: 7pt)[承前页 #h(1fr) #money(p.cents)] }
    }),
  ),
  ..d.rows.slice(0, -1).map(row).flatten(),
  table.cell(colspan: 6, inset: 0pt, fill: white, last),
  table.footer(table.cell(colspan: 6, inset: 0pt, context {
    let p = progress.get()
    if p.count < d.rows.len() { subtotal(p) }
  })),
)
