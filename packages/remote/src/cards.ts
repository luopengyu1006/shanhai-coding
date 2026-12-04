// §remote-v1 — 飞书卡片渲染（纯函数）。
//
//   只用飞书卡片 2.0 的稳定元素：markdown / hr / note / button / form /
//   select_static / input / multi_select_static。所有内容都做长度裁剪，
//   避免超过卡片 JSON 体积上限（30KB）。

import type {
  FeishuCard,
  RemoteAskPending,
  RemoteMissionPending,
  RemotePermissionPending,
  RemotePermissionRuleView,
  RemoteProjectConfig,
  RemoteSessionInfo,
} from './types.ts';

const CARD_SCHEMA = '2.0';
const MAX_MARKDOWN = 6_000;
const MAX_OPTIONS_PER_QUESTION = 6;

type CardElement = Record<string, unknown>;

function plain(content: string): Record<string, unknown> {
  return { tag: 'plain_text', content };
}

function md(content: string): CardElement {
  return { tag: 'markdown', content: clip(content, MAX_MARKDOWN) };
}

function note(content: string): CardElement {
  // 卡片 2.0 已移除 note 元素（200861 unsupported tag note）→ 用「小号 markdown」代替
  return { tag: 'markdown', content: clip(content, 500), text_size: 'notation' };
}

/** 折叠面板（卡片 2.0 collapsible_panel）：思考过程默认收起，点开才展开。 */
function collapsible(title: string, content: string, expanded: boolean): CardElement {
  return {
    tag: 'collapsible_panel',
    expanded,
    header: { title: { tag: 'markdown', content: clip(title, 120) } },
    elements: [{ tag: 'markdown', content: clip(content, 4_000) }],
  };
}

function tail(text: string, max: number): string {
  return text.length <= max ? text : text.slice(text.length - max);
}

/** 与桌面右栏一致的 token 单位格式（<1k 原数 / k / M）。 */
function formatTokens(n: number): string {
  if (!Number.isFinite(n) || n < 0) return '0';
  if (n < 1_000) return `${Math.round(n)}`;
  if (n < 10_000) return `${(n / 1_000).toFixed(1)}k`;
  if (n < 1_000_000) return `${Math.round(n / 1_000)}k`;
  if (n < 10_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  return `${Math.round(n / 1_000_000)}M`;
}

/** 上下文占用文案：与桌面右栏一致（当前 / 上限 tokens · 百分比）。 */
function contextLine(context: { used: number; total: number }): string {
  const pct = context.total > 0 ? (context.used / context.total) * 100 : 0;
  return `上下文 ${formatTokens(context.used)} / ${formatTokens(context.total)} tokens · ${pct.toFixed(1)}%`;
}

function button(input: {
  text: string;
  value: Record<string, unknown>;
  type?: 'default' | 'primary' | 'danger';
}): CardElement {
  return {
    tag: 'button',
    text: plain(clip(input.text, 40)),
    type: input.type ?? 'default',
    size: 'small',
    behaviors: [{ type: 'callback', value: input.value }],
  };
}

function card(input: {
  title: string;
  template?: string;
  subtitle?: string;
  elements: CardElement[];
}): FeishuCard {
  return {
    schema: CARD_SCHEMA,
    config: { update_multi: true, width_mode: 'fill' },
    header: {
      title: plain(clip(input.title, 80)),
      ...(input.subtitle !== undefined ? { subtitle: plain(clip(input.subtitle, 120)) } : {}),
      template: input.template ?? 'blue',
    },
    body: { elements: input.elements },
  };
}

export function clip(text: string, max: number): string {
  if (text.length <= max) return text;
  return `${text.slice(0, Math.max(0, max - 20))}\n…（已截断）`;
}

// ── 启动卡（无绑定时选项目 + 填需求） ────────────────────────────────

export function buildLauncherCard(input: {
  projects: readonly RemoteProjectConfig[];
  defaultAlias: string | null;
  workspaceLabel?: string;
  /** 提交动作（默认 launcher.submit；入口卡用 entry.start） */
  action?: Record<string, unknown>;
  title?: string;
  intro?: string;
}): FeishuCard {
  const projects = input.projects.slice(0, 20);
  if (projects.length === 0) {
    return card({
      title: '还没有配置项目',
      template: 'red',
      elements: [
        md('请在桌面端「设置 → 远程」或配置文件 `remote.feishu.projects` 中添加项目别名后重试。'),
      ],
    });
  }
  const options = projects.map((p) => ({
    text: plain(`${p.label}（${p.alias}）`),
    value: p.alias,
  }));
  const defaultIndex = Math.max(
    0,
    projects.findIndex((p) => p.alias === input.defaultAlias),
  );
  return card({
    title: input.title ?? '开始一个任务',
    template: 'blue',
    ...(input.workspaceLabel !== undefined ? { subtitle: input.workspaceLabel } : {}),
    elements: [
      md(
        input.intro ??
          '选一个项目，填一句任务描述。任务留空则只创建会话，等你在对话里发第一条消息。',
      ),
      {
        tag: 'form',
        name: 'launcher',
        elements: [
          {
            tag: 'select_static',
            name: 'project',
            placeholder: plain('选择项目'),
            options,
            initial_option: options[defaultIndex]?.value ?? options[0]?.value,
          },
          {
            tag: 'input',
            name: 'task',
            placeholder: plain('任务描述（可留空）'),
            // 卡片 2.0 的 input.max_length 上限是 1000，超过会被飞书拒绝整张卡片（230099）
            max_length: 1000,
          },
          {
            tag: 'button',
            name: 'submit',
            text: plain('提交并开始'),
            type: 'primary',
            form_action_type: 'submit',
            behaviors: [{ type: 'callback', value: input.action ?? { k: 'launcher.submit' } }],
          },
        ],
      },
      note('长需求建议：先提交建会话，再在对话里继续补充。'),
    ],
  });
}

/**
 * §remote-entry-card — 同步群里的常驻「新建会话」入口卡：
 *   选目录 → 填需求 → 开始，提交后在群里开新话题（不需要记项目别名、不需要打命令）。
 */
export function buildEntryCard(input: {
  projects: readonly RemoteProjectConfig[];
  defaultAlias: string | null;
}): FeishuCard {
  return buildLauncherCard({
    projects: input.projects,
    defaultAlias: input.defaultAlias,
    action: { k: 'entry.start' },
    title: '新建会话',
    intro:
      '选一个工作目录，填一句需求，点「开始」即可新建会话（会在这里开一个独立话题）。\n任务留空则只建会话，稍后在话题里发第一条消息。',
  });
}

// ── ask_user 卡片 ─────────────────────────────────────────────────────

export function buildAskCard(input: {
  requestId: string;
  sessionTitle: string;
  runId: string;
  questions: RemoteAskPending['questions'];
  answered: Readonly<Record<string, string>>;
  expiresAt: string | null;
}): FeishuCard {
  const elements: CardElement[] = [
    md(`会话：**${clip(input.sessionTitle, 60)}**\n时间：${formatTime(new Date().toISOString())}`),
  ];
  input.questions.forEach((q, index) => {
    const key = String(index);
    const answered = input.answered[key];
    elements.push({ tag: 'hr' });
    elements.push(
      md(
        `**${clip(q.header, 40)}**${q.multiSelect ? '（可多选）' : ''}\n${clip(q.question, 800)}` +
          (answered !== undefined && answered.length > 0
            ? `\n\n已选：**${clip(answered, 200)}**`
            : ''),
      ),
    );
    const options = q.options.slice(0, MAX_OPTIONS_PER_QUESTION);
    if (options.length === 0) {
      elements.push(note('请直接回复本条消息给出答案。'));
      return;
    }
    if (q.multiSelect) {
      elements.push({
        tag: 'form',
        name: `ask_${index}`,
        elements: [
          {
            tag: 'multi_select_static',
            name: `q${index}`,
            placeholder: plain('选择一项或多项'),
            options: options.map((o) => ({
              text: plain(`${o.label} — ${clip(o.description, 60)}`),
              value: o.label,
            })),
          },
          {
            tag: 'button',
            name: 'submit',
            text: plain('确认这一题'),
            type: 'primary',
            form_action_type: 'submit',
            behaviors: [
              {
                type: 'callback',
                value: { k: 'ask.answerMulti', requestId: input.requestId, q: index },
              },
            ],
          },
        ],
      });
      return;
    }
    elements.push(
      md(
        options
          .map((o, i) => `${i + 1}. **${clip(o.label, 30)}** — ${clip(o.description, 80)}`)
          .join('\n'),
      ),
    );
    for (const o of options) {
      elements.push(
        button({
          text: o.label,
          value: {
            k: 'ask.answer',
            requestId: input.requestId,
            q: index,
            labels: o.label,
          },
          type: 'primary',
        }),
      );
    }
  });
  elements.push({ tag: 'hr' });
  elements.push(
    note(
      `也可以直接回复本条消息回答（多题时按顺序）。` +
        (input.expiresAt !== null ? ` 有效期至 ${formatTime(input.expiresAt)}。` : ''),
    ),
  );
  elements.push(
    button({
      text: '取消这次提问',
      value: { k: 'ask.cancel', requestId: input.requestId },
      type: 'danger',
    }),
  );
  return card({
    title: '需要你确认',
    template: 'orange',
    subtitle: input.questions.map((q) => q.header).join(' · '),
    elements,
  });
}

// ── 权限审批卡片 ──────────────────────────────────────────────────────

export function buildPermissionCard(input: {
  requestId: string;
  summary: string;
  pending: RemotePermissionPending;
  allowSessionScope: boolean;
  allowBroadScope?: boolean;
}): FeishuCard {
  const detail = input.pending.detail as unknown as Record<string, unknown>;
  const requiresReview = detail['requiresReview'] === true;
  const elements: CardElement[] = [
    md(`**工具**：${clip(input.summary, 300)}`),
    md(`**会话**：${clip(input.pending.sessionId ?? '(unknown)', 80)}`),
  ];
  const raw = safeJson(detail);
  if (raw.length > 0) elements.push(md(`\`\`\`\n${clip(raw, 2_000)}\n\`\`\``));
  if (requiresReview) elements.push(note('该操作属于敏感项：只能「仅本次允许」。'));
  elements.push({ tag: 'hr' });
  elements.push(
    button({
      text: '仅本次允许',
      value: { k: 'perm.decide', requestId: input.requestId, decision: 'allow' },
      type: 'primary',
    }),
  );
  if (input.allowSessionScope && !requiresReview) {
    elements.push(
      button({
        text: '本会话都允许',
        value: { k: 'perm.decide', requestId: input.requestId, decision: 'allow_session' },
      }),
    );
  }
  if (input.allowBroadScope === true && !requiresReview) {
    elements.push(
      button({
        text: '本次运行都允许',
        value: { k: 'perm.decide', requestId: input.requestId, decision: 'allow_run' },
      }),
      button({
        text: '本项目允许',
        value: { k: 'perm.decide', requestId: input.requestId, decision: 'allow_project' },
      }),
      button({
        text: '全局允许',
        value: { k: 'perm.decide', requestId: input.requestId, decision: 'allow_global' },
      }),
    );
  }
  // 拒绝可附原因（对齐桌面审批弹窗）；原因随 form_value 回传。
  elements.push({
    tag: 'form',
    name: 'deny_form',
    elements: [
      {
        tag: 'input',
        name: 'reason',
        placeholder: plain('拒绝原因（可选）'),
        max_length: 300,
      },
      {
        tag: 'button',
        name: 'deny',
        text: plain('拒绝'),
        type: 'danger',
        form_action_type: 'submit',
        behaviors: [
          {
            type: 'callback',
            value: { k: 'perm.decide', requestId: input.requestId, decision: 'deny' },
          },
        ],
      },
    ],
  });
  return card({
    title: '权限审批',
    template: requiresReview ? 'red' : 'orange',
    elements,
  });
}

// ── 任务书（mission）待批准卡片 ──────────────────────────────────────

export function buildMissionCard(input: { pending: RemoteMissionPending }): FeishuCard {
  return card({
    title: '任务书待批准',
    template: 'orange',
    subtitle: `${input.pending.taskId} · ${input.pending.kind}`,
    elements: [
      md(`项目：\`${clip(input.pending.workspace, 200)}\``),
      md(clip(input.pending.detail, 2_000)),
      { tag: 'hr' },
      button({
        text: '批准并继续',
        value: { k: 'mission.approve', taskId: input.pending.taskId },
        type: 'primary',
      }),
      note('批准会触发任务书继续执行（等价于桌面端「批准」按钮）。'),
    ],
  });
}

// ── 进度 / 结果卡片 ───────────────────────────────────────────────────

export function buildProgressCard(input: {
  sessionId: string;
  title: string;
  workspace: string;
  status: string;
  lines: readonly string[];
  /** 流式摘要：最近一段生成内容（streamMode=off 时缺省） */
  streamText?: string;
  /** 流式摘要：最近一段思考内容（reasoning.delta；streamMode=off 时缺省） */
  streamThinking?: string;
  /** 上下文占用（与桌面右栏一致：当前 / 上限 tokens） */
  context?: { used: number; total: number } | null;
  running: boolean;
  /** §remote-user-input：最近一条用户输入（卡片上展示，让用户知道本轮在跑什么） */
  lastUserInput?: string;
  /** §remote-queue：排队中的消息条数 */
  queuedCount?: number;
}): FeishuCard {
  // §remote-card-simple：结束后只留「会话 + 按钮」，过程信息（阶段/思考/生成中/上下文）全部收起
  const elements: CardElement[] = [
    md(`会话：**${clip(input.title, 80)}**\n项目：\`${clip(input.workspace, 200)}\``),
  ];
  // §remote-user-input：展示用户最近发的内容，让用户确认「我发的话被收到了」
  const userInput = input.lastUserInput?.trim() ?? '';
  if (userInput.length > 0) {
    elements.push(md(`**你刚发的内容**：\n\`\`\`\n${clip(userInput, 1_000)}\n\`\`\``));
  }
  if (input.running) {
    elements.push({ tag: 'hr' }, md(clip(input.lines.slice(-14).join('\n'), 2_000)));
    // §remote-lines-truncate：被截断的早期进度行放进折叠面板，不静默丢弃
    if (input.lines.length > 14) {
      const older = input.lines.slice(0, input.lines.length - 14);
      elements.push(
        collapsible(`更早的进度（${older.length} 条，点开查看）`, older.join('\n'), false),
      );
    }
    const thinking = input.streamThinking?.trim() ?? '';
    if (thinking.length > 0) {
      // 思考过程：默认折叠，点开可见最近一段（尾部窗口，控制整卡体积）
      elements.push(
        collapsible(
          `思考中…（已生成 ${thinking.length} 字，点开查看最近内容）`,
          `\`\`\`\n${tail(thinking, 1_200)}\n\`\`\``,
          false,
        ),
      );
    }
    const streamText = input.streamText?.trim() ?? '';
    if (streamText.length > 0) {
      // 阶段性摘要：最新生成内容（尾部），不刷屏
      elements.push({ tag: 'hr' });
      elements.push(md(`**生成中…**\n\`\`\`\n${clip(streamText.slice(-1_800), 1_800)}\n\`\`\``));
    }
    // §remote-queue：排队中的消息条数
    const queued = input.queuedCount ?? 0;
    if (queued > 0) {
      elements.push(note(`📋 排队中：${queued} 条消息等待执行`));
    }
    if (input.context) {
      elements.push(note(contextLine(input.context)));
    }
  }
  const actions: CardElement[] = [];
  if (input.running) {
    actions.push(
      button({
        text: '停止运行',
        value: { k: 'session.stop', sessionId: input.sessionId },
        type: 'danger',
      }),
    );
  } else {
    actions.push(
      button({
        text: '新会话',
        value: { k: 'session.new' },
        type: 'primary',
      }),
      button({
        text: '导出完整记录',
        value: { k: 'session.export', sessionId: input.sessionId },
      }),
    );
  }
  elements.push({ tag: 'hr' }, ...actions);
  return card({
    title: input.running ? '任务进行中' : '任务已结束',
    template: input.running ? 'blue' : statusTemplate(input.status),
    elements,
  });
}

/**
 * §remote-stream：run 结束后的唯一一条「结果」卡片。
 *   - 思考过程放在折叠面板里（默认收起），和正文同一张卡，方便一起看
 *   - 正文用 markdown 原样渲染；超长时调用方改发 .md 文件，不再分多张卡
 */
export function buildResultCard(input: {
  sessionTitle: string;
  thinking?: string;
  content: string;
  context?: { used: number; total: number } | null;
}): FeishuCard {
  const elements: CardElement[] = [];
  const thinking = input.thinking?.trim() ?? '';
  if (thinking.length > 0) {
    elements.push(collapsible(`思考过程（${thinking.length} 字，点开查看）`, thinking, false));
  }
  elements.push(md(input.content));
  elements.push({ tag: 'hr' });
  const context = input.context ? contextLine(input.context) : '';
  elements.push(
    note(`会话：${clip(input.sessionTitle, 60)}${context.length > 0 ? ` · ${context}` : ''}`),
  );
  return card({
    title: '回答',
    template: 'green',
    elements,
  });
}

// ── 会话列表 / 待办中心 / 帮助 ────────────────────────────────────────

export function buildSessionsCard(input: {
  sessions: readonly RemoteSessionInfo[];
  currentSessionId: string | null;
}): FeishuCard {
  if (input.sessions.length === 0) {
    return card({
      title: '还没有远程会话',
      template: 'grey',
      elements: [md('直接发一句话即可开始一个新任务。')],
    });
  }
  const elements: CardElement[] = [];
  for (const s of input.sessions.slice(0, 8)) {
    const current = s.id === input.currentSessionId ? '（当前）' : '';
    elements.push(
      md(
        `**${clip(s.title || '(未命名)', 60)}**${current}\n${statusLabel(s.status)} · 最近活动 ${formatTime(s.updatedAt)}\n\`${s.id}\``,
      ),
    );
    elements.push(
      button({
        text: '切换到这条',
        value: { k: 'session.switch', sessionId: s.id },
      }),
      button({ text: '导出记录', value: { k: 'session.export', sessionId: s.id } }),
      { tag: 'hr' },
    );
  }
  return card({ title: '最近会话', template: 'blue', elements });
}

export function buildPendingCenterCard(input: {
  asks: readonly RemoteAskPending[];
  permissions: readonly RemotePermissionPending[];
  missions: readonly RemoteMissionPending[];
}): FeishuCard {
  const elements: CardElement[] = [];
  const total = input.asks.length + input.permissions.length + input.missions.length;
  if (total === 0) {
    elements.push(md('当前没有待处理事项。'));
  }
  for (const ask of input.asks.slice(0, 6)) {
    elements.push(
      md(
        `**提问** · ${clip(ask.questions.map((q) => q.header).join(' / ') || 'ask_user', 80)}\n会话 \`${ask.sessionId}\` · ${formatTime(ask.createdAt)}`,
      ),
      button({
        text: '处理这条提问',
        value: { k: 'pending.openAsk', requestId: ask.requestId },
        type: 'primary',
      }),
      { tag: 'hr' },
    );
  }
  for (const perm of input.permissions.slice(0, 6)) {
    elements.push(
      md(
        `**权限** · ${clip(perm.summary, 120)}\n会话 \`${perm.sessionId ?? 'unknown'}\` · ${formatTime(perm.createdAt)}`,
      ),
      button({
        text: '处理这条审批',
        value: { k: 'pending.openPermission', requestId: perm.requestId },
        type: 'primary',
      }),
      { tag: 'hr' },
    );
  }
  for (const mission of input.missions.slice(0, 6)) {
    elements.push(
      md(
        `**任务书** · ${clip(mission.taskId, 60)} · ${mission.kind}\n${clip(mission.detail, 200)}`,
      ),
      button({
        text: '处理这条任务书',
        value: { k: 'pending.openMission', taskId: mission.taskId },
        type: 'primary',
      }),
      { tag: 'hr' },
    );
  }
  elements.push(
    button({ text: '刷新', value: { k: 'pending.refresh' } }),
    note(`共 ${total} 条待处理 · ${formatTime(new Date().toISOString())}`),
  );
  return card({
    title: `待办中心（${total}）`,
    template: total > 0 ? 'orange' : 'green',
    elements,
  });
}

export function buildHelpCard(): FeishuCard {
  return card({
    title: '命令',
    template: 'grey',
    elements: [
      md(
        [
          '- 直接发一句话：新任务（未绑定时弹启动卡）',
          '- 发图片 / 文件：保存到会话工作区并交给模型处理',
          '- `/new`：开新会话（弹项目选择卡，换工作目录用）',
          '- `/new <项目别名> <任务>`：直接在别的项目开新会话并发起任务',
          '- `/pending`：待办中心（提问 / 权限 / 任务书）',
          '- `/sessions`：会话列表（含桌面端会话）',
          '- `/switch <序号|sessionId>`：切换当前会话',
          '- `/use <项目别名>`：切项目并开新会话',
          '- `/steer <内容>`：向正在跑的会话插话',
          '- `/stop`：停止当前运行',
          '- `/history [条数]`：导出当前会话完整记录',
          '- `/send <相对路径>`：把工作区里的文件发回飞书',
          '- `/rules`：查看权限规则',
          '- `/rule add <session|project|global> <allow|deny> <工具名>`：新增规则',
          '- `/rule rm <规则id>`：删除规则',
          '- `/where`：查看当前 chat_id / thread（配置同步群用）',
          '- `/help`：本帮助',
        ].join('\n'),
      ),
    ],
  });
}

// ── 权限规则（对齐桌面「权限规则」面板） ─────────────────────────────

export function buildRulesCard(input: { rules: readonly RemotePermissionRuleView[] }): FeishuCard {
  const elements: CardElement[] = [];
  if (input.rules.length === 0) {
    elements.push(md('当前没有持久化的权限规则。'));
  }
  for (const rule of input.rules.slice(0, 12)) {
    elements.push(
      md(
        `**${rule.effect === 'deny' ? '拒绝' : '允许'}** · \`${clip(rule.toolName, 60)}\`\n` +
          `范围 ${rule.scope}${rule.note !== null ? ` · ${clip(rule.note, 80)}` : ''}\n` +
          `\`${rule.id}\``,
      ),
      button({ text: '删除这条规则', value: { k: 'rule.remove', id: rule.id } }),
      { tag: 'hr' },
    );
  }
  elements.push(
    note(
      '新增：/rule add <session|project|global> <allow|deny> <工具名> · 删除：/rule rm <规则id>',
    ),
  );
  return card({ title: `权限规则（${input.rules.length}）`, template: 'grey', elements });
}

// ── 桌面会话同步话题的根卡片 ─────────────────────────────────────────

export function buildSessionTopicCard(input: {
  title: string;
  workspaceRoot: string;
  sessionId: string;
}): FeishuCard {
  return card({
    title: `会话：${input.title || '(未命名)'}`,
    template: 'blue',
    elements: [
      md(
        `**项目**：\`${clip(input.workspaceRoot, 200)}\`\n` +
          `**会话**：\`${input.sessionId}\`\n\n` +
          '这个会话在桌面端创建，之后的进度会更新在本话题；直接在话题里发消息即可续聊。',
      ),
      note('提示：/history 导出完整记录 · /stop 停止运行'),
    ],
  });
}

/** §remote-card-transfer：旧进度卡被新卡取代时，标记为灰色「已转移」提示。 */
export function buildCardTransferredCard(): FeishuCard {
  return card({
    title: '已转移',
    template: 'grey',
    elements: [md('本次进度已转移到下方新卡片，请查看最新消息下方的进度卡。')],
  });
}

export function buildNoticeCard(input: {
  title: string;
  content: string;
  template?: string;
}): FeishuCard {
  return card({
    title: input.title,
    template: input.template ?? 'red',
    elements: [md(clip(input.content, 2_000))],
  });
}

// ── helpers ───────────────────────────────────────────────────────────

function statusTemplate(status: string): string {
  if (status === 'completed') return 'green';
  if (status === 'failed' || status === 'error' || status === 'timeout') return 'red';
  if (status === 'interrupted' || status === 'awaiting_user') return 'orange';
  return 'grey';
}

function statusLabel(status: string): string {
  const map: Record<string, string> = {
    idle: '空闲',
    running: '运行中',
    awaiting_permission: '等待审批',
    awaiting_user: '等待回答',
    paused: '已暂停',
    failed: '失败',
    completed: '已完成',
    interrupted: '已中断',
    timeout: '已超时',
    archived: '已归档',
  };
  return map[status] ?? status;
}

function safeJson(value: unknown): string {
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return '';
  }
}

export function formatTime(iso: string): string {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return iso;
  // 固定 Asia/Shanghai 展示（远程用户基本在国内）
  return new Date(ms + 8 * 60 * 60 * 1000).toISOString().slice(5, 16).replace('T', ' ');
}
