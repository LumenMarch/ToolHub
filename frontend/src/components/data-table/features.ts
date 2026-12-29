import {
  columnFacetingFeature,
  columnFilteringFeature,
  columnVisibilityFeature,
  globalFilteringFeature,
  metaHelper,
  rowPaginationFeature,
  rowSelectionFeature,
  rowSortingFeature,
  tableFeatures,
  type Column,
  type ReactTable,
  type Row,
  type RowData,
} from '@tanstack/react-table'

/** 列 meta（版本层传递单元格样式类与列显示名）。 */
export interface DataTableColumnMeta {
  className?: string
  thClassName?: string
  tdClassName?: string
  /** 列显示名（用于"显示列"菜单等 UI 文案） */
  title?: string
}

/**
 * 共享表格特性注册（TanStack Table v9 按特性裁剪 API）。
 *
 * 用到的能力：列显隐、列筛选 + 全局筛选、分面（筛选下拉计数）、
 * 服务端分页、行选择、列排序（列头组件读取排序状态）。
 * 行模型全部由服务端处理，因此不注册 filtered/sorted/paginated 等客户端行模型。
 */
export const dataTableFeatures = tableFeatures({
  columnFilteringFeature,
  columnVisibilityFeature,
  columnFacetingFeature,
  globalFilteringFeature,
  rowPaginationFeature,
  rowSelectionFeature,
  rowSortingFeature,
  columnMeta: metaHelper<DataTableColumnMeta>(),
})

export type DataTableFeatures = typeof dataTableFeatures

/** 带共享特性的 React 表格实例类型（含响应式 `state`）。 */
export type DataTable<TData extends RowData> = ReactTable<DataTableFeatures, TData>

/** 带共享特性的列类型。 */
export type DataTableColumn<TData extends RowData, TValue = unknown> = Column<
  DataTableFeatures,
  TData,
  TValue
>

/** 带共享特性的行类型。 */
export type DataTableRow<TData extends RowData> = Row<DataTableFeatures, TData>
