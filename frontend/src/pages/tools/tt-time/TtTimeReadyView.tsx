import React, { useRef, useState } from 'react';
import type { UseMutationResult } from '@tanstack/react-query';
import {
  Activity,
  ArrowUp,
  BoxSelect,
  Database,
  GitCompare,
  RefreshCw,
  Sparkles,
} from 'lucide-react';

import { Checkbox } from '@/components/ui/checkbox';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import {
  Card,
  CardAction,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from '@/components/ui/card';
import { Field, FieldLabel } from '@/components/ui/field';
import { Input } from '@/components/ui/input';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Markdown } from '@/components/ui/markdown';
import { Spinner } from '@/components/ui/spinner';
import { LoadingSignal } from '@/components/LoadingSignal';
import { Bubble, BubbleContent } from '@/components/ui/bubble';
import {
  InputGroup,
  InputGroupAddon,
  InputGroupButton,
  InputGroupTextarea,
} from '@/components/ui/input-group';
import { Message, MessageContent } from '@/components/ui/message';
import {
  MessageScroller,
  MessageScrollerButton,
  MessageScrollerContent,
  MessageScrollerItem,
  MessageScrollerProvider,
  MessageScrollerViewport,
} from '@/components/ui/message-scroller';
import {
  TtHistogramChart,
  TtPercentCurveChart,
  type HistogramMode,
} from './charts';
import {
  formatStationNumericName,
  type AnalysisContext,
  type Bin,
  type StationBoxGroup,
  type Stats,
} from './lib';
import type { ActiveModule, AnalysisResult, BackendProcessResponse } from './types';
import { StatItem } from './StatItem';
import { streamTtTimeChat, type TtTimeChatTurn } from './analysisStream';
import { TtTimeExtraModules } from './TtTimeExtraModules';

export type TtTimeReadyViewProps = {
  fileName: string;
  processData: BackendProcessResponse | null;
  activeModule: ActiveModule;
  setActiveModule: (m: ActiveModule) => void;
  reset: () => void;
  /** 参数变化后的后端重算进行中：图表区显示加载层，避免看起来像没响应 */
  isRecomputing: boolean;
  excludeFail: boolean;
  setExcludeFail: (v: boolean) => void;
  mode: HistogramMode;
  setMode: (m: HistogramMode) => void;
  binWidthStr: string;
  setBinWidthStr: (v: string) => void;
  station: string;
  setStation: (v: string) => void;
  stations: string[];
  allStationBoxGroups: StationBoxGroup[];
  stats: Stats;
  bins: Bin[];
  analysisContext: AnalysisContext | null;
  adviceMutation: UseMutationResult<AnalysisResult, Error, AnalysisContext, unknown>;
  /** 流式过程中已到达的正文（done 之后以 data.advice 为准） */
  streamingAdvice: string;
  /** 非空表示模型服务不可用，按钮置灰并直接显示原因 */
  llmBlockedReason: string | null;
};

const MODULE_TABS: { id: ActiveModule; label: string; Icon: typeof Activity }[] = [
  { id: 'distribution', label: '1. 测试时间分布', Icon: Activity },
  { id: 'boxplot', label: '2. 机台测试时间箱线图', Icon: BoxSelect },
  { id: 'comparison', label: '3. 机台数据对比', Icon: GitCompare },
];

/** 模块切换的胶囊 tab 组。 */
const ModuleTabs: React.FC<{
  activeModule: ActiveModule;
  onSelect: (module: ActiveModule) => void;
}> = ({ activeModule, onSelect }) => (
  <div className="inline-flex rounded-lg border bg-muted/50 p-1 text-muted-foreground">
    {MODULE_TABS.map(({ id, label, Icon }) => (
      <button
        key={id}
        type="button"
        onClick={() => onSelect(id)}
        className={`inline-flex items-center gap-2 rounded-md px-3 py-1.5 text-xs font-medium ${
          activeModule === id
            ? 'bg-background text-foreground shadow-xs font-semibold'
            : 'hover:text-foreground'
        }`}
      >
        <Icon className="size-3.5" />
        {label}
      </button>
    ))}
  </div>
);

function adviceErrorOf(
  mutation: UseMutationResult<AnalysisResult, Error, AnalysisContext, unknown>,
): string | null {
  if (mutation.isError && mutation.error instanceof Error) {
    return mutation.error.message;
  }
  return mutation.data?.error ?? null;
}

/** 落款行：完成时署名，进行中转圈；失败后两者都不显示，失败信息由告警承担。 */
const AdviceFooter: React.FC<{
  adviceMutation: UseMutationResult<AnalysisResult, Error, AnalysisContext, unknown>;
}> = ({ adviceMutation }) => {
  const done = adviceMutation.data;
  if (done) {
    return (
      <p className="text-xs text-muted-foreground">
        {done.model} · 耗时 {done.elapsedMs} ms
      </p>
    );
  }
  // 只有请求还挂着才显示“思考中”：流内 error 之后 mutation 已失败，
  // 再转圈就是在骗用户
  if (!adviceMutation.isPending) return null;
  return (
    <p className="flex items-center gap-2 text-xs text-muted-foreground">
      <Spinner className="size-3" />
      模型思考中，正文逐字输出…
    </p>
  );
};

interface AdviceChatProps {
  analysisContext: AnalysisContext;
  advice: string;
  blocked: boolean;
}

type AdviceChatTurn = TtTimeChatTurn & { id: number };

/** 初始分析完成后的多轮追问：保留历史对话并持续流式输出回答。 */
const AdviceChat: React.FC<AdviceChatProps> = ({ analysisContext, advice, blocked }) => {
  const [turns, setTurns] = useState<AdviceChatTurn[]>([]);
  const [question, setQuestion] = useState('');
  const [streaming, setStreaming] = useState('');
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const abortRef = useRef<AbortController | null>(null);
  const nextIdRef = useRef(0);

  const makeTurn = (role: TtTimeChatTurn['role'], content: string): AdviceChatTurn => {
    const id = nextIdRef.current;
    nextIdRef.current += 1;
    return { id, role, content };
  };

  React.useEffect(
    () => () => {
      abortRef.current?.abort();
    },
    [],
  );

  const submit = async () => {
    const q = question.trim();
    if (!q || pending || blocked) return;
    setError('');
    setQuestion('');
    const prior = turns;
    setTurns([...prior, makeTurn('user', q)]);
    setPending(true);
    setStreaming('');
    const controller = new AbortController();
    abortRef.current = controller;
    try {
      const result = await streamTtTimeChat(
        analysisContext,
        {
          advice,
          history: prior.slice(-10).map(({ role, content }) => ({ role, content })),
          question: q,
        },
        {
          signal: controller.signal,
          onDelta: (text) => setStreaming((prev) => prev + text),
        },
      );
      if (controller.signal.aborted) return;
      const assistantTurn = makeTurn('assistant', result.advice);
      setTurns((prev) => [...prev, assistantTurn]);
      setStreaming('');
    } catch (err) {
      if (controller.signal.aborted) return;
      setTurns(prior);
      setQuestion(q);
      setError(err instanceof Error ? err.message : '追问失败，请重试');
    } finally {
      if (abortRef.current === controller) abortRef.current = null;
      setPending(false);
    }
  };

  return (
    <div className="flex flex-col gap-3 border-t pt-3">
      {turns.length > 0 || pending ? (
        <div className="h-80 min-h-0 overflow-hidden rounded-xl border bg-muted/20">
          <MessageScrollerProvider autoScroll>
            <MessageScroller className="h-full">
              <MessageScrollerViewport>
                <MessageScrollerContent className="p-3">
                  {turns.map((turn) =>
                    turn.role === 'user' ? (
                      <MessageScrollerItem
                        key={turn.id}
                        messageId={String(turn.id)}
                        scrollAnchor
                      >
                        <Message align="end">
                          <MessageContent>
                            <Bubble align="end" variant="muted">
                              <BubbleContent>{turn.content}</BubbleContent>
                            </Bubble>
                          </MessageContent>
                        </Message>
                      </MessageScrollerItem>
                    ) : (
                      <MessageScrollerItem key={turn.id} messageId={String(turn.id)}>
                        <Message>
                          <MessageContent className="gap-3">
                            <Markdown>{turn.content}</Markdown>
                          </MessageContent>
                        </Message>
                      </MessageScrollerItem>
                    ),
                  )}
                  {pending ? (
                    <MessageScrollerItem messageId="streaming">
                      <Message>
                        <MessageContent className="gap-3">
                          {streaming ? (
                            <Markdown>{streaming}</Markdown>
                          ) : (
                            <p className="flex items-center gap-2 px-3 text-xs text-muted-foreground">
                              <Spinner className="size-3" />
                              模型思考中，回答逐字输出…
                            </p>
                          )}
                        </MessageContent>
                      </Message>
                    </MessageScrollerItem>
                  ) : null}
                </MessageScrollerContent>
              </MessageScrollerViewport>
              <MessageScrollerButton />
            </MessageScroller>
          </MessageScrollerProvider>
        </div>
      ) : null}

      {error ? (
        <Alert variant="destructive">
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      ) : null}

      <form
        onSubmit={(event) => {
          event.preventDefault();
          void submit();
        }}
        className="w-full"
      >
        <InputGroup>
          <InputGroupTextarea
            value={question}
            onChange={(event) => setQuestion(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter' && !event.shiftKey) {
                event.preventDefault();
                if (!pending && !blocked && question.trim()) void submit();
              }
            }}
            placeholder="继续向大模型提问，例如：哪台机台异常最多？"
            aria-label="向大模型追问"
            maxLength={2000}
            disabled={pending || blocked}
            className="min-h-14"
          />
          <InputGroupAddon align="block-end" className="pt-1">
            <InputGroupButton
              type="submit"
              variant="default"
              size="icon-sm"
              className="ml-auto"
              disabled={!question.trim() || pending || blocked}
            >
              {pending ? <Spinner /> : <ArrowUp />}
              <span className="sr-only">发送问题</span>
            </InputGroupButton>
          </InputGroupAddon>
        </InputGroup>
      </form>
    </div>
  );
};

interface AdviceCardProps {
  analysisContext: AnalysisContext | null;
  adviceMutation: UseMutationResult<AnalysisResult, Error, AnalysisContext, unknown>;
  /** 流式过程中已到达的正文（done 之后以 data.advice 为准） */
  streamingAdvice: string;
  llmBlockedReason: string | null;
}

const TtTimeAdviceCard: React.FC<AdviceCardProps> = ({
  analysisContext,
  adviceMutation,
  streamingAdvice,
  llmBlockedReason,
}) => {
  const adviceError = adviceErrorOf(adviceMutation);
  // 先取完整结果，没结果时用流式片段；这样“正文逐字出现”与“完成后带署名”不冲突
  const renderedAdvice = adviceMutation.data?.advice || streamingAdvice || null;
  const analysisDone =
    Boolean(adviceMutation.data?.advice) && !adviceMutation.isPending;
  const chatKey = analysisContext
    ? `${analysisContext.fileName}|${analysisContext.stationFilter}|${analysisContext.totalRows}|${adviceMutation.submittedAt}`
    : '';

  return (
    <Card>
      <CardHeader>
        <CardTitle>AI 分析建议</CardTitle>
        <CardDescription>
          {llmBlockedReason ?? '本地大模型 · 结论逐字生成'}
        </CardDescription>
        {analysisContext ? (
          <CardAction>
            <Button
              type="button"
              size="sm"
              disabled={adviceMutation.isPending || Boolean(llmBlockedReason)}
              onClick={() => adviceMutation.mutate(analysisContext)}
            >
              <Sparkles data-icon="inline-start" />
              {adviceMutation.isPending ? '分析中…' : '开始分析'}
            </Button>
          </CardAction>
        ) : null}
      </CardHeader>
      <CardContent className="flex flex-col gap-3">
        {adviceError ? (
          <Alert variant="destructive">
            <AlertDescription>{adviceError}</AlertDescription>
          </Alert>
        ) : null}
        {renderedAdvice ? (
          <div className="flex flex-col gap-2">
            <Markdown className="leading-relaxed">{renderedAdvice}</Markdown>
            <AdviceFooter adviceMutation={adviceMutation} />
          </div>
        ) : (
          <p className="text-sm text-muted-foreground">
            基于当前筛选的统计结果调用本地大模型分析。
          </p>
        )}
        {analysisDone && analysisContext && adviceMutation.data?.advice ? (
          <AdviceChat
            key={chatKey}
            analysisContext={analysisContext}
            advice={adviceMutation.data.advice}
            blocked={Boolean(llmBlockedReason)}
          />
        ) : null}
      </CardContent>
    </Card>
  );
};

export const TtTimeReadyView: React.FC<TtTimeReadyViewProps> = ({
  fileName,
  processData,
  activeModule,
  setActiveModule,
  reset,
  isRecomputing,
  excludeFail,
  setExcludeFail,
  mode,
  setMode,
  binWidthStr,
  setBinWidthStr,
  station,
  setStation,
  stations,
  allStationBoxGroups,
  stats,
  bins,
  analysisContext,
  adviceMutation,
  streamingAdvice,
  llmBlockedReason,
}) => {
  const filteredFailCount = Math.max(
    0,
    (processData?.totalRows ?? 0) - (processData?.filteredRows ?? 0),
  );

  return (
    <div className="flex w-full min-w-0 flex-col gap-6">
      <div className="flex flex-wrap items-center justify-between gap-4 rounded-lg border bg-card p-4 shadow-xs">
        <div className="flex min-w-0 items-center gap-2">
          <Database className="size-4 shrink-0 text-primary" />
          <span className="truncate font-medium text-foreground">{fileName}</span>
          <span className="text-xs text-muted-foreground">
            ({allStationBoxGroups.length} 台机台 · {processData?.totalRows ?? 0} 条记录 · 计算耗时{' '}
            {processData?.elapsedMs ?? 0} ms)
          </span>
        </div>
        <ModuleTabs activeModule={activeModule} onSelect={setActiveModule} />
        <Button
          type="button"
          variant="outline"
          size="sm"
          onClick={reset}
          title="清除当前数据集与恢复记录，重新选择文件"
        >
          <RefreshCw data-icon="inline-start" />
          重置
        </Button>
      </div>

      <div className="flex flex-wrap items-center justify-between gap-4 rounded-lg border bg-muted/20 px-4 py-3">
        <div className="flex items-center gap-3">
          <Checkbox
            id="tt-exclude-fail"
            checked={excludeFail}
            onCheckedChange={(checked) => setExcludeFail(Boolean(checked))}
          />
          <label
            htmlFor="tt-exclude-fail"
            className="cursor-pointer text-sm font-medium leading-none select-none"
          >
            去除不良品数据 (Test Pass/Fail Status != PASS)
          </label>
        </div>
        <div className="text-xs text-muted-foreground">
          当前已过滤 Fail 样本数：
          <span className="font-semibold text-foreground">{filteredFailCount}</span> 条
        </div>
      </div>

      <div className="relative flex min-w-0 flex-col gap-6" aria-busy={isRecomputing || undefined}>
      {activeModule === 'distribution' ? (
        <div className="flex flex-col gap-6">
          <Card>
            <CardHeader>
              <CardTitle>统计口径</CardTitle>
            </CardHeader>
            <CardContent>
              <div className="flex flex-col gap-5 md:flex-row md:items-end md:gap-6">
                <Field className="flex-1">
                  <FieldLabel>统计模式</FieldLabel>
                  <div className="flex flex-wrap items-center gap-2">
                    <Button
                      type="button"
                      size="sm"
                      variant={mode === 'percent' ? 'default' : 'outline'}
                      onClick={() => setMode('percent')}
                    >
                      占比 %
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      variant={mode === 'count' ? 'default' : 'outline'}
                      onClick={() => setMode('count')}
                    >
                      样本数 Count
                    </Button>
                  </div>
                </Field>
                <Field className="w-full md:w-44">
                  <FieldLabel htmlFor="tt-bin-width">分箱宽度（秒）</FieldLabel>
                  <Input
                    id="tt-bin-width"
                    type="number"
                    min="1"
                    step="1"
                    value={binWidthStr}
                    onChange={(e) => setBinWidthStr(e.target.value)}
                  />
                </Field>
                <Field className="flex-1">
                  <FieldLabel htmlFor="tt-station">Station ID</FieldLabel>
                  <Select value={station} onValueChange={setStation}>
                    <SelectTrigger id="tt-station">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="all">全部机台（不区分）</SelectItem>
                      {stations.map((s) => (
                        <SelectItem key={s} value={s}>
                          {formatStationNumericName(s) === s
                            ? s
                            : `${formatStationNumericName(s)} (${s})`}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </Field>
              </div>
            </CardContent>
          </Card>
          <div className="grid items-start gap-6 lg:grid-cols-[24rem_minmax(0,1fr)]">
            <div className="flex min-w-0 flex-col gap-6">
              <Card>
                <CardHeader>
                  <CardTitle>测试时间总结</CardTitle>
                </CardHeader>
                <CardContent>
                  <dl className="divide-y divide-border/60">
                    <StatItem label="样本数" value={stats.count} unit="" />
                    <StatItem label="最大 Max" value={stats.max} />
                    <StatItem label="最小 Min" value={stats.min} />
                    <StatItem label="Q1" value={stats.q1} />
                    <StatItem label="Q2 中位数" value={stats.q2} />
                    <StatItem label="Q3" value={stats.q3} />
                  </dl>
                </CardContent>
              </Card>
              <TtTimeAdviceCard
                analysisContext={analysisContext}
                adviceMutation={adviceMutation}
                streamingAdvice={streamingAdvice}
                llmBlockedReason={llmBlockedReason}
              />
            </div>
            <div className="flex min-w-0 flex-col gap-6">
              <Card>
                <CardHeader>
                  <CardTitle>测试时间分布</CardTitle>
                </CardHeader>
                <CardContent>
                  <TtHistogramChart bins={bins} mode={mode} height={460} className="w-full" />
                </CardContent>
              </Card>
              <Card>
                <CardHeader>
                  <CardTitle>测试时间占比曲线</CardTitle>
                </CardHeader>
                <CardContent>
                  <TtPercentCurveChart bins={bins} height={320} className="w-full" />
                </CardContent>
              </Card>
            </div>
          </div>
        </div>
      ) : null}

      <TtTimeExtraModules
        activeModule={activeModule}
        fileName={fileName}
        allStationBoxGroups={allStationBoxGroups}
      />

      {/* 参数变化后的重算要几秒：在图表区盖一层加载层，否则切换 Station ID 看起来像没反应 */}
      {isRecomputing ? (
        <div className="absolute inset-0 z-10 flex items-start justify-center rounded-xl bg-background/60 backdrop-blur-[2px]">
          <div className="mt-16 rounded-lg border bg-card px-4 py-3 shadow-md">
            <LoadingSignal
              label="正在重算…"
              detail="按当前 Station ID / 过滤条件重新计算"
              ariaLabel="后端正在按新参数重新计算测试时间数据"
            />
          </div>
        </div>
      ) : null}
      </div>
    </div>
  );
};
