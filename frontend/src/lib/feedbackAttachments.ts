import { toPng } from 'html-to-image';

export type FeedbackAttachmentSource =
  | 'file'
  | 'screenshot'
  | 'auto-screenshot';

export interface FeedbackAttachment {
  id: string;
  file: File;
  source: FeedbackAttachmentSource;
  previewUrl?: string;
}

export interface FeedbackModule {
  id: string;
}

let pendingAttachments: FeedbackAttachment[] = [];
let pendingToolId: string | null = null;
let attachmentSequence = 0;

function createId(source: FeedbackAttachmentSource): string {
  attachmentSequence += 1;
  return `${source}-${Date.now()}-${attachmentSequence}`;
}

/** 创建反馈附件记录，可传入图片预览 DataURL。 */
export function createFeedbackAttachment(
  file: File,
  source: FeedbackAttachmentSource,
  previewUrl?: string,
): FeedbackAttachment {
  return { id: createId(source), file, source, previewUrl };
}

/** 读取图片文件为 DataURL，用于列表缩略图预览。 */
export function readImagePreviewUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      resolve(typeof reader.result === 'string' ? reader.result : '');
    };
    reader.onerror = () => {
      reject(reader.error ?? new Error('读取图片预览失败'));
    };
    reader.readAsDataURL(file);
  });
}

export function setPendingFeedbackAttachments(
  attachments: FeedbackAttachment[],
) {
  pendingAttachments = attachments;
}

export function peekPendingFeedbackAttachments(): FeedbackAttachment[] {
  return pendingAttachments;
}

export function setPendingFeedbackToolId(toolId: string | null) {
  pendingToolId = toolId;
}

export function peekPendingFeedbackToolId(): string | null {
  return pendingToolId;
}

export function clearPendingFeedbackAttachments() {
  pendingAttachments = [];
  pendingToolId = null;
}

function dataUrlToBlob(dataUrl: string): Blob {
  const [header, base64] = dataUrl.split(',');
  const mime = /data:([^;]+)/.exec(header)?.[1] ?? 'image/png';
  const binary = atob(base64 ?? '');
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }
  return new Blob([bytes], { type: mime });
}

function formatStamp(date = new Date()): string {
  const pad = (value: number) => String(value).padStart(2, '0');
  return [
    date.getFullYear(),
    pad(date.getMonth() + 1),
    pad(date.getDate()),
    '-',
    pad(date.getHours()),
    pad(date.getMinutes()),
    pad(date.getSeconds()),
  ].join('');
}

async function capturePageScreenshot(
  module: FeedbackModule,
): Promise<{ file: File; previewUrl: string }> {
  const width = Math.min(
    Math.max(document.documentElement.clientWidth, 320),
    1600,
  );
  const height = Math.min(
    Math.max(document.documentElement.scrollHeight, window.innerHeight),
    2400,
  );
  const bodyBackground = getComputedStyle(document.body).backgroundColor;
  const backgroundColor =
    bodyBackground && bodyBackground !== 'rgba(0, 0, 0, 0)'
      ? bodyBackground
      : '#ffffff';

  const dataUrl = await toPng(document.body, {
    cacheBust: true,
    skipFonts: true,
    pixelRatio: 1,
    width,
    height,
    backgroundColor,
    style: {
      width: `${width}px`,
      height: `${height}px`,
      overflow: 'hidden',
    },
  });

  const blob = dataUrlToBlob(dataUrl);
  return {
    file: new File(
      [blob],
      `feedback-screenshot-${module.id}-${formatStamp()}.png`,
      { type: 'image/png' },
    ),
    previewUrl: dataUrl,
  };
}

/** 在工具页面触发反馈时自动生成当前网页截图。 */
export async function captureModuleFeedbackAttachments(
  module: FeedbackModule,
): Promise<FeedbackAttachment[]> {
  const { file, previewUrl } = await capturePageScreenshot(module);
  return [createFeedbackAttachment(file, 'auto-screenshot', previewUrl)];
}
