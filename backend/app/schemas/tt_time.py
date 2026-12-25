"""tt-time 分析建议与高速计算接口模型。"""

from typing import Literal

from pydantic import BaseModel, Field


class TtTimeStats(BaseModel):
    """测试时间统计概括（单位：秒）。"""

    count: int = 0
    min: float | None = None
    max: float | None = None
    q1: float | None = None
    q2: float | None = None
    q3: float | None = None
    mean: float | None = None


class TtTimeBin(BaseModel):
    """单个测试时间分箱。"""

    label: str
    count: int
    percent: float


class TtTimeStationCount(BaseModel):
    """单个机台的样本条数。"""

    id: str
    count: int


class TtTimeTail(BaseModel):
    """基于真实样本的长尾统计。"""

    iqrThreshold: float = 0
    outlierCount: int = 0
    outlierPercent: float = 0


class TtTimeStationStat(BaseModel):
    """传给 LLM 的单机台统计（用于机台排序与异常定位）。"""

    id: str
    count: int = 0
    mean: float = 0.0
    min: float = 0.0
    q1: float = 0.0
    median: float = 0.0
    q3: float = 0.0
    max: float = 0.0
    p95: float = 0.0
    p99: float = 0.0
    longTailCount: int = 0
    longTailPercent: float = 0.0


class TtTimeChatTurn(BaseModel):
    """初始分析后的追问对话轮次。"""

    role: Literal["user", "assistant"]
    content: str = Field(min_length=1, max_length=4000)


class TtTimeAnalyzeRequest(BaseModel):
    """分析请求：前端在当前筛选下算好的统计结构；可选带追问继续对话。"""

    fileName: str = Field(default="", description="源文件名")
    stationFilter: str = Field(default="all", description="当前筛选机台，all 表示全部")
    uploadId: str = Field(default="", max_length=128, description="当前上传文件 ID")
    excludeFail: bool = Field(default=True, description="是否过滤不良品")
    totalRows: int = Field(default=0, ge=0, description="当前筛选下的样本条数")
    stats: TtTimeStats = Field(default_factory=TtTimeStats)
    distribution: list[TtTimeBin] = Field(default_factory=list)
    percentiles: dict[str, float] = Field(default_factory=dict)
    tail: TtTimeTail = Field(default_factory=TtTimeTail)
    stations: list[TtTimeStationCount] = Field(default_factory=list)
    stationStats: list[TtTimeStationStat] = Field(default_factory=list, max_length=200)
    advice: str = Field(
        default="",
        max_length=20000,
        description="初始分析结论，追问时作为助手上下文",
    )
    history: list[TtTimeChatTurn] = Field(
        default_factory=list,
        max_length=12,
        description="之前的追问对话（不含当前问题）",
    )
    question: str | None = Field(
        default=None,
        max_length=2000,
        description="追问内容；为空表示执行初始分析",
    )


class TtTimeAnalyzeResponse(BaseModel):
    """分析结论载荷。"""

    advice: str
    model: str
    elapsedMs: int
    error: str | None = None


# ---------------------------------------------------------------------------
# 后端高速计算服务 Schema
# ---------------------------------------------------------------------------


class HistogramBinModel(BaseModel):
    label: str
    lo: float
    hi: float
    count: int
    percent: float


class CdfPointModel(BaseModel):
    x: float
    y: float


class StationBoxGroupModel(BaseModel):
    stationId: str
    stationNumeric: str
    count: int
    min: float
    q1: float
    median: float
    q3: float
    max: float
    iqr: float
    whiskerLow: float
    whiskerHigh: float
    outliers: list[float]
    mean: float = 0.0
    p95: float = 0.0
    p99: float = 0.0
    longTailCount: int = 0
    longTailPercent: float = 0.0


class StationComparisonRowModel(BaseModel):
    label: str
    values: dict[str, float]


class StationComparisonTableModel(BaseModel):
    stations: list[str]
    stationNumerics: list[str]
    rows: list[StationComparisonRowModel]


class TtTimeProcessRequest(BaseModel):
    upload_id: str = Field(description="Tus 上传文件 ID")
    bin_width: float = Field(
        default=10.0,
        gt=0,
        le=3600,
        allow_inf_nan=False,
        description="分箱宽度（秒）",
    )
    station_filter: str = Field(default="all", description="机台筛选")
    exclude_fail: bool = Field(default=True, description="是否过滤不良品")


class TtTimeProcessResponse(BaseModel):
    filename: str
    totalRows: int
    filteredRows: int
    stations: list[str]
    stats: TtTimeStats
    bins: list[HistogramBinModel]
    cdf: list[CdfPointModel]
    stationBoxGroups: list[StationBoxGroupModel]
    comparisonTable: StationComparisonTableModel
    percentiles: dict[str, float] = Field(default_factory=dict)
    tail: TtTimeTail = Field(default_factory=TtTimeTail)
    elapsedMs: int
