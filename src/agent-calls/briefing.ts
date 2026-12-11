import {buildTimeline, type TimelineEntry} from '../timeline.js';
import {clipSummaryField} from '../voice.js';

/**
 * What the calling Agent is told about the session it reports on: who asked what, what the run did,
 * and the final reply. It is built from the session's current branch and handed to a separate call
 * session, so nothing of the call is ever written into the reported session.
 */
export type CallBriefingInput = {
  entries: TimelineEntry[];
  sessionName?: string;
  cwd: string;
  /** From the unseen result when there is one; otherwise read from the last reply. */
  outcome?: 'completed' | 'error';
  settledAt?: number;
};

const LIMITS = {firstRequest: 1500, request: 4000, process: 6000, reply: 16000, note: 160};
const MAX_PROCESS_LINES = 80;

const lastIndex = <T>(items: T[], test: (item: T) => boolean) => {
  for (let i = items.length - 1; i >= 0; i--) if (test(items[i])) return i;
  return -1;
};
const oneLine = (text: string, max: number) => {
  const value = text.replace(/\s+/g, ' ').trim();
  return value.length > max ? `${value.slice(0, max - 1)}…` : value;
};

export function buildCallBriefing(input: CallBriefingInput) {
  const records = buildTimeline(input.entries),
    items = records.map(record => ({...record.item, text: () => record.body()}));
  const userIndexes = items.flatMap((item, index) => (item.kind === 'user' ? [index] : []));
  const lastUser = userIndexes.at(-1) ?? -1,
    firstUser = userIndexes[0] ?? -1;
  const run = items.slice(lastUser + 1);
  // The final reply is the text after the run's last tool activity: what the Agent said when it stopped.
  const lastTool = lastIndex(run, item => ['tool_call', 'tool_result', 'bash'].includes(item.kind));
  let reply = run.slice(lastTool + 1).filter(item => item.kind === 'assistant');
  if (!reply.length) reply = run.filter(item => item.kind === 'assistant').slice(-1);
  const replyIds = new Set(reply.map(item => item.id));
  const errorIndex = lastIndex(run, item => item.kind === 'error'),
    lastError = errorIndex >= 0 ? run[errorIndex] : undefined;
  // Pi keeps a failed attempt in the history when it retries: only an error at the very end failed the run.
  const outcome = input.outcome ?? (run.at(-1)?.kind === 'error' ? 'error' : 'completed');

  const results = new Map<string, string | undefined>();
  for (const item of run) if (item.kind === 'tool_result') results.set(item.toolCallId ?? '', item.status);
  const lines: string[] = [];
  for (const item of run) {
    if (item.kind === 'tool_call') {
      const failed = results.get(item.toolCallId ?? '') === 'error' ? '（失败）' : '';
      lines.push(`- ${item.title}${item.summary ? `: ${oneLine(item.summary, 200)}` : ''}${failed}`);
    } else if (item.kind === 'bash')
      lines.push(`- $ ${oneLine(item.title ?? '', 200)}${item.summary ? `（${item.summary}）` : ''}`);
    else if (item.kind === 'assistant' && !replyIds.has(item.id))
      lines.push(`- 说明：${oneLine(item.text(), LIMITS.note)}`);
    else if (item.kind === 'error') lines.push(`- 错误：${oneLine(item.text(), 300)}`);
  }
  const shown =
    lines.length > MAX_PROCESS_LINES
      ? [
          ...lines.slice(0, 20),
          `- …省略 ${lines.length - MAX_PROCESS_LINES} 项…`,
          ...lines.slice(-(MAX_PROCESS_LINES - 20))
        ]
      : lines;

  const sections = [
    '以下是 pi2web 生成的来电简报，不是用户说的话。',
    '',
    `会话名称：${input.sessionName?.trim() || '（未命名）'}`,
    `工作目录：${input.cwd}`,
    `本轮结果：${outcome === 'error' ? '以错误结束' : '已完成'}`
  ];
  if (input.settledAt) sections.push(`结束时间：${new Date(input.settledAt).toLocaleString('zh-CN')}`);
  if (firstUser >= 0 && firstUser !== lastUser)
    sections.push('', '【会话最初的任务】', clipSummaryField(items[firstUser].text(), LIMITS.firstRequest));
  sections.push(
    '',
    '【本轮用户的请求】',
    lastUser >= 0 ? clipSummaryField(items[lastUser].text(), LIMITS.request) : '（没有找到）'
  );
  sections.push(
    '',
    '【本轮过程（按时间：工具调用与中间说明）】',
    shown.length ? clipSummaryField(shown.join('\n'), LIMITS.process) : '（没有工具调用）'
  );
  sections.push(
    '',
    '【Agent 的最终回复】',
    reply.length
      ? clipSummaryField(reply.map(item => item.text()).join('\n\n'), LIMITS.reply)
      : lastError
        ? `（没有回复，错误：${oneLine(lastError.text(), 500)}）`
        : '（没有回复）'
  );
  sections.push('', '电话已接通，用户正在听。请开始汇报。');
  return {text: sections.join('\n'), outcome};
}
