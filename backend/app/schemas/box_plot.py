"""box-plot 接口响应模型。"""

from typing import Literal

from pydantic import BaseModel, Field


class BoxPlotColumnsRequest(BaseModel):
    """列类型预览请求，引用已完成的 tus 上传。"""

    upload_id: str = Field(..., min_length=1, description="数据文件上传 ID")


class BoxPlotAnalyzeRequest(BaseModel):
    """箱线图分析请求：数值列必填，分组列可选（缺省全量单组）。"""

    upload_id: str = Field(..., min_length=1, description="数据文件上传 ID")
    value_col: str = Field(..., min_length=1, description="数值列名")
    group_col: str | None = Field(default=None, description="分组列名，缺省不分组")
    time_unit: Literal["day", "shift", "hour"] | None = Field(
        default=None,
        description="时间列分组粒度：日 / 8 小时班次 / 小时；仅对时间列生效",
    )
    quartile_method: Literal["R7", "JMP"] = Field(
        default="JMP",
        description="分位算法：默认 JMP Type 6；R7 对齐 Excel/numpy",
    )
    group_values: list[str] | None = Field(
        default=None,
        description="限定分析的分组值；空或省略表示该列全部水平",
    )
    exclude_fail: bool = Field(
        default=True,
        description="去除 Test Pass/Fail Status 不为 PASS 的行；默认开启",
    )


class BoxPlotGroupValuesRequest(BaseModel):
    """分组列唯一值请求，供列配置里筛选。"""

    upload_id: str = Field(..., min_length=1, description="数据文件上传 ID")
    group_col: str = Field(..., min_length=1, description="分组列名")
    time_unit: Literal["day", "shift", "hour"] | None = Field(
        default=None,
        description="时间列分组粒度；非时间列省略",
    )
    exclude_fail: bool = Field(
        default=True,
        description="去除 Test Pass/Fail Status 不为 PASS 的行；默认开启",
    )


class GroupValuesResponse(BaseModel):
    """分组列唯一值。"""

    values: list[str]
    total: int
    truncated: bool


class ColumnMeta(BaseModel):
    """单列类型推断结果。"""

    name: str
    kind: Literal["numeric", "text", "datetime", "other"]
    non_null_count: int
    # 采样行内的唯一值数量（含空值），供前端过滤高基数分组列
    distinct_count: int = 0


class ColumnsResponse(BaseModel):
    """列预览载荷：前端据此生成数值列 / 分组列下拉选项。"""

    filename: str
    rows: int
    # 类型按前 SAMPLE_ROWS 行推断（大文件不整读）
    sampled: bool
    columns: list[ColumnMeta]
    # 数据预览（前 PREVIEW_ROWS 行，列顺序与 columns 一致），供用户确认选列
    preview_columns: list[str]
    preview_rows: list[list[str]]
    # 自动排除的 AtlasLog 规格行数（上限/下限/单位行）
    excluded_rows: int = 0


class GroupStatModel(BaseModel):
    """一个分组的箱线图统计量。"""

    name: str
    count: int
    min: float
    q1: float
    median: float
    q3: float
    max: float
    iqr: float
    fence_low: float
    fence_high: float
    whisker_low: float
    whisker_high: float
    outlier_count: int
    # 渲染用离群点（每组上限 100），完整数量看 outlier_count
    outliers: list[float]


class AnalyzeResponse(BaseModel):
    """箱线图统计载荷。"""

    filename: str
    value_column: str
    group_column: str | None
    # 时间分组粒度；普通列分组时为 None
    group_time_unit: Literal["day", "shift", "hour"] | None = None
    # 分位数算法约定（Hyndman-Fan R7，与 numpy / Excel QUARTILE.INC 一致）
    quartile_method: str = "JMP Type 6"
    # 后端按 Tukey fences 计算；前端可切换 min-max 仅影响渲染
    whisker: str = "tukey"
    total_rows: int
    used_rows: int
    skipped_rows: int
    # 状态为 FAIL 被排除的行数；未识别到状态列时 fail_column 为 None
    excluded_fail_rows: int = 0
    fail_column: str | None = None
    groups: list[GroupStatModel]
