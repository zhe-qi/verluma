# 打印模板与样例验收

在已安装 printing 的仓库根目录运行以下命令。第一次准备编译器和字体后，生成样例可以离线执行。

```bash
pnpm run build:printing
pnpm --filter @verluma/api printing:examples
```

打开 `output/pdf/` 下的五份 PDF。每份都通过 [main.ts](main.ts) 调用与字典相同的编译器。样例使用虚构数据，不提供对应的业务接口。

| 文件             | 验收重点                                                                                    |
| ---------------- | ------------------------------------------------------------------------------------------- |
| `assessment.pdf` | 两次自评的五个维度、图例、10 道题的明细和变化值                                             |
| `report.pdf`     | 目录跳转、章节书签、图文交叉引用、80 条附录记录与重复表头                                   |
| `issue.pdf`      | 无价仓库联、长品名、库位批次、按单位分别汇总的实发数量、末行与签收区                        |
| `statement.pdf`  | 68 笔销售、收款与退货。区分期初、每页发生额、承前与结转、全期发生额和期末应收               |
| `quotation.pdf`  | 同一张报价单的传统企业、现代企业、国际贸易版。三页共用单号和七条明细，含税合计 10,003.40 元 |

## 回归检查

```bash
pnpm test apps/api/src/features/printing/examples/data.test.ts
pnpm --filter @verluma/api printing:examples --all
uv run --no-project --python 3.12 --with pymupdf==1.28.2 --with pillow==13.0.0 --with zxing-cpp==3.2.2 python apps/api/src/features/printing/examples/check.py
```

最后一步只用于验收。若使用内网环境，可预装上面的三个 Python 包后直接运行 [check.py](check.py)。加 `--all` 会在 `output/pdf/regressions/` 下写入额外样例和虚构输入清单。请勿将真实业务数据写入样例清单。

- 回归脚本按页读取实际文字、页码、目录链接、书签和矢量图形。出库单用 22 行与 23 行验证分页临界点，另测单行和计价联。对账单按排入的单号逐笔重算，覆盖负数、抵消为零、末页负小计和中途余额已等于期末余额。
- 报价单另测修改单号及折扣、日元整数、三位小数和 Letter 纸。以 300 dpi 栅格化单头，再独立解码 QR 和 Code 39 并对照业务单号。[码图生成器](codes.ts) 只处理 1 至 17 位大写英文字母、数字和连字符，固定使用 QR 版本 1-L。码图不含报价或访问凭证。实体打印和扫码枪需在目标设备上另行验证。
- 更换字体、纸张或模板后重新检查首尾页、长文本、单价金额列、图表与签字空白。当前分页边界只适用于本组样例。

## 添加一种业务文档

1. 参考 [data.ts](data.ts) 和 [report.ts](report.ts) 组织数据。正式接入时由服务端校验用途、权限、记录可见性和审批状态，再按用途投影字段。无价联不传价格、合计或大写，盲盘联不传账存数量。只把授权后的数据交给模板。
2. 为每种用途限制可接受的内容。示例报告固定为五个维度、一张图、最多五个观察章节和 80 条附录明细。扩展时应校验段落长度、图片数量及字节数。单据需要非空明细，单条超高和超长备注应在业务端拒绝或专门设计附页。量表评分、计价、折扣与税额由业务域确认。样例人民币大写仅适用 0 至 99,999,999.99 元，金额以整数分传入。
3. 在 [templates](../templates/) 新增独立的 Typst 文件，通过 `json("data.json")` 读取数据，图片路径固定为 `assets/` 下的文件。保留原生表格、目录和引用功能。禁止从业务文本拼接源码、调用外部包或读取用户给出的路径。纸张、语言和主题各自配置，切换样式不改变币种或授权范围。
4. 在 [catalog.ts](../templates/catalog.ts) 登记标识、版本及使用 LF 换行的源码 SHA-256。把样例加到 [data.ts](data.ts)，在 [check.py](check.py) 中增加验收断言。可选业务模块的模板和加载器应随所属模块裁剪，确保缺省工程没有反向依赖。

字段分组参考 [OpenPrint 出库单](https://github.com/haiming236/openprint/blob/257533071aeee63501379d9fd546c19c0b91b107/src/repository/mock/data/demo-template.ts)、[Odoo 销售报价](https://github.com/odoo/odoo/blob/19.0/addons/sale/report/ir_actions_report_templates.xml) 和 [ERPNext 对账说明](https://docs.frappe.io/erpnext/process-statement-of-accounts)。模板、数据和 SVG 在项目内独立实现。八个领域的 34 种单据是后续规划。
