import '@tanstack/react-table'

declare module '@tanstack/react-table' {
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  interface ColumnMeta<TData, TValue> {
    // 同时作用于表头与单元格：用于承载对齐（text-start/center/end）与最小宽度（min-w-*）
    className?: string
    tdClassName?: string
    thClassName?: string
  }
}
