import type {ExtensionAPI, ToolDefinition} from '@earendil-works/pi-coding-agent';
import {StringEnum} from '@earendil-works/pi-ai';
import {Type} from 'typebox';
import type {
  ControlSessionAction,
  ControlSessionInput,
  CreateSessionInput,
  ListSessionsInput,
  ReadSessionInput,
  SendMessageInput
} from './service.js';
import type {ScheduleTaskInput} from '../schedules.js';

/**
 * In-process bridge owned by the pi2web server behind the cross-agent tools.
 * No pairing code or HTTP endpoint enters model context.
 */
export type CrossAgentToolBridge = {
  listWorkspaces: () => unknown;
  listModels: (
    callerId: string,
    input: {workspaceId?: string; relativeCwd?: string; cwd?: string}
  ) => Promise<unknown>;
  listTemplates: () => unknown;
  listSessions: (callerId: string, input: ListSessionsInput) => Promise<unknown>;
  readSession: (input: ReadSessionInput) => Promise<unknown>;
  createSession: (callerId: string, input: CreateSessionInput) => Promise<unknown>;
  sendMessage: (callerId: string, input: SendMessageInput) => Promise<unknown>;
  watchSessions: (
    callerId: string,
    input: {
      action: 'list' | 'watch' | 'unwatch';
      sessionId?: string;
      group?: string;
      label?: string;
      watchId?: string;
    }
  ) => unknown;
  controlSession: (callerId: string, input: ControlSessionInput) => Promise<unknown>;
  listSchedules: () => unknown;
  listScheduleRuns: (taskId?: string, limit?: number) => unknown;
  createSchedule: (callerId: string, input: ScheduleTaskInput & {cwd?: string}) => Promise<unknown>;
  updateSchedule: (
    callerId: string,
    id: string,
    patch: Partial<ScheduleTaskInput> & {cwd?: string}
  ) => Promise<unknown>;
  deleteSchedule: (id: string) => unknown;
  runScheduleNow: (id: string) => Promise<unknown>;
};

export const CROSS_AGENT_TOOL_NAMES = new Set([
  'pi2web_list_workspaces',
  'pi2web_list_models',
  'pi2web_list_sessions',
  'pi2web_read_session',
  'pi2web_create_session',
  'pi2web_send_message',
  'pi2web_watch_sessions',
  'pi2web_control_session',
  'pi2web_list_schedules',
  'pi2web_create_schedule',
  'pi2web_update_schedule',
  'pi2web_delete_schedule',
  'pi2web_run_schedule'
]);

/**
 * How to use the tools. Pi adds a tool's guidelines to the system prompt while the tool is active, so they
 * come and go with the tools, also in the middle of a session.
 */
export const CROSS_AGENT_GUIDELINES = [
  'The pi2web_* tools reach the other Pi2Web sessions: find and read them, create sessions in configured workspaces, send them messages, control them, and manage scheduled tasks. A session is identified by its sessionId. Use them when the user asks you to involve other sessions or when splitting the work clearly helps; otherwise do the work yourself.',
  'Start with pi2web_list_workspaces or pi2web_list_sessions when you do not know which workspaces or sessions exist.',
  "To act on another session's result, pass notifyOnComplete: true to pi2web_create_session or pi2web_send_message (or use pi2web_watch_sessions); give the parallel sessions of one stage the same notifyGroup to be woken once with all their results. Then tell the user what you started and end your turn: do not sleep, poll, or busy-wait. pi2web pushes a [pi2web completion notification] into this conversation.",
  'pi2web_read_session returns compact summaries; fetch the body of one itemId only when you need it.',
  'Scheduled tasks (pi2web_*_schedule) start every run in a fresh, empty context and archive their results under their own history directory (runs/, latest.md, optional memory.md).'
];

const asJsonResult = (data: unknown) => ({
  content: [{type: 'text' as const, text: JSON.stringify(data, null, 2)}],
  details: {data}
});

/**
 * Inline Pi extension of every pi2web session. Its tools are registered inactive: pi2web activates them
 * while cross-agent communication is on (`isEnabled`), and refuses a call that arrives while it is off.
 */
export function createCrossAgentExtension(
  sessionId: string,
  bridge: CrossAgentToolBridge,
  isEnabled: () => boolean = () => true
) {
  return function crossAgentExtension(pi: ExtensionAPI) {
    const register = (tool: ToolDefinition<any>): void =>
      pi.registerTool({
        ...tool,
        defaultActive: false,
        async execute(...args) {
          if (!isEnabled()) throw new Error('Cross-agent communication is turned off for this session');
          return tool.execute(...args);
        }
      });

    register({
      name: 'pi2web_list_workspaces',
      label: 'List Workspaces',
      description: 'List all configured Pi2Web workspaces (workspaceId, label, and rootPath).',
      promptSnippet: 'List configured Pi2Web workspaces and their root directories',
      parameters: Type.Object({}, {additionalProperties: false}),
      async execute() {
        return asJsonResult({workspaces: bridge.listWorkspaces()});
      }
    });

    register({
      name: 'pi2web_list_models',
      label: 'List Available Models',
      description:
        'List models available in Pi (provider, id, name, reasoning) plus the current default model and Agent templates. Without a workspace it lists the models available in your own working directory. Useful before launching multi-model workers or reviews.',
      promptSnippet: 'List available LLM models and Agent templates for creating sessions',
      parameters: Type.Object(
        {
          workspaceId: Type.Optional(
            Type.String({description: 'Optional workspaceId to scope model discovery'})
          ),
          relativeCwd: Type.Optional(Type.String({description: 'Relative path inside workspaceId'})),
          cwd: Type.Optional(Type.String({description: 'Optional absolute directory inside a workspace'}))
        },
        {additionalProperties: false}
      ),
      async execute(_id, input: any) {
        const [capabilities, templates] = await Promise.all([
          bridge.listModels(sessionId, input ?? {}),
          Promise.resolve(bridge.listTemplates())
        ]);
        return asJsonResult({capabilities, templates});
      }
    });

    register({
      name: 'pi2web_list_sessions',
      label: 'List Sessions',
      description:
        'List Pi2Web sessions, newest first: those open in pi2web (open: true) with their status, activity phase, queue, follow-up outcome, cross-agent communication and your completion watches, and the Pi session files of the workspaces that are not open (open: false; sending a message to one opens it). query matches name, directory and sessionId; includeContent=true also searches recent message text (slower, bounded).',
      promptSnippet: 'List and search Pi2Web sessions and their live status',
      promptGuidelines: CROSS_AGENT_GUIDELINES,
      parameters: Type.Object(
        {
          query: Type.Optional(Type.String({description: 'Substring to match'})),
          workspaceId: Type.Optional(Type.String()),
          cwd: Type.Optional(Type.String({description: 'Directory path or prefix'})),
          open: Type.Optional(
            Type.Boolean({
              description: 'Only sessions open in pi2web (true) or only those that are not (false)'
            })
          ),
          status: Type.Optional(
            StringEnum([
              'unloaded',
              'starting',
              'idle',
              'streaming',
              'waiting_for_user',
              'error',
              'stopping',
              'stopped'
            ] as const)
          ),
          crossAgent: Type.Optional(
            Type.Boolean({
              description:
                'Only sessions with cross-agent communication on (true) or off (false); you cannot message or control the former'
            })
          ),
          includeContent: Type.Optional(
            Type.Boolean({description: 'Also search recent message text for query (slower, bounded)'})
          ),
          includeSelf: Type.Optional(Type.Boolean({description: 'Include your own session (default false)'})),
          limit: Type.Optional(Type.Integer({minimum: 1, maximum: 50}))
        },
        {additionalProperties: false}
      ),
      async execute(_id, input: any) {
        return asJsonResult(await bridge.listSessions(sessionId, input ?? {}));
      }
    });

    register({
      name: 'pi2web_read_session',
      label: 'Read Session',
      description:
        'Read a paginated transcript summary of a session, open or not. Pass itemId to fetch the full body of one collapsed item (such as a tool result).',
      promptSnippet: 'Read messages and summaries of a Pi2Web session',
      parameters: Type.Object(
        {
          sessionId: Type.String({minLength: 1}),
          limit: Type.Optional(
            Type.Integer({minimum: 1, maximum: 80, description: 'Items per page (default 30)'})
          ),
          before: Type.Optional(
            Type.String({description: 'Item ID for loading an older page (from nextBefore)'})
          ),
          itemId: Type.Optional(Type.String({description: 'Fetch raw body slice of a single timeline item'})),
          offset: Type.Optional(
            Type.Integer({minimum: 0, description: 'Character offset when reading a long itemId body'})
          ),
          maxChars: Type.Optional(
            Type.Integer({
              minimum: 100,
              maximum: 64000,
              description: 'Max characters to return for itemId (default 16000)'
            })
          ),
          includeToolArgs: Type.Optional(Type.Boolean({description: 'Include tool call argument JSON'})),
          includeThinking: Type.Optional(
            Type.Boolean({description: 'Include thinking blocks (default false)'})
          )
        },
        {additionalProperties: false}
      ),
      async execute(_id, input: any) {
        return asJsonResult(await bridge.readSession(input));
      }
    });

    register({
      name: 'pi2web_create_session',
      label: 'Create Session',
      description:
        'Create a new session inside a configured workspace (by cwd or workspaceId+relativeCwd). Optionally specify model, thinkingLevel, templateId, sessionName, and immediately send initialPrompt with optional completion notification. The new session does not get the pi2web_* tools.',
      promptSnippet: 'Create (and optionally prompt + watch) a new session',
      parameters: Type.Object(
        {
          workspaceId: Type.Optional(Type.String({description: 'Target workspace ID'})),
          relativeCwd: Type.Optional(
            Type.String({description: 'Relative path inside workspaceId (default ".")'})
          ),
          cwd: Type.Optional(
            Type.String({
              description: 'Absolute directory inside a configured workspace (auto-matches workspace)'
            })
          ),
          model: Type.Optional(
            Type.Object(
              {provider: Type.String({minLength: 1}), modelId: Type.String({minLength: 1})},
              {additionalProperties: false}
            )
          ),
          thinkingLevel: Type.Optional(Type.String()),
          templateId: Type.Optional(Type.String({description: 'Optional system prompt template ID'})),
          sessionName: Type.Optional(Type.String({description: 'Display title for the new session'})),
          initialPrompt: Type.Optional(
            Type.String({description: 'If set, immediately send this prompt to start work'})
          ),
          notifyOnComplete: Type.Optional(
            Type.Boolean({
              description:
                'Push a completion notification back here when initialPrompt finishes; then end your turn instead of polling'
            })
          ),
          notifyGroup: Type.Optional(
            Type.String({
              description:
                'Optional barrier group name: wait until all sessions in this group finish, then notify once'
            })
          ),
          notifyLabel: Type.Optional(
            Type.String({description: 'Short role/label shown in completion notifications'})
          )
        },
        {additionalProperties: false}
      ),
      async execute(_id, input: any) {
        return asJsonResult(await bridge.createSession(sessionId, input ?? {}));
      }
    });

    register({
      name: 'pi2web_send_message',
      label: 'Send Message to Session',
      description:
        'Send a prompt, follow-up, or steer message to a session (one that is not open is opened). Set notifyOnComplete=true (optionally with notifyGroup) to receive an automatic completion notification when it finishes; then end your turn instead of polling. Sessions that have cross-agent communication on cannot be messaged.',
      promptSnippet: 'Send a prompt, follow-up, or steer message to a session',
      parameters: Type.Object(
        {
          sessionId: Type.String({minLength: 1}),
          message: Type.String({minLength: 1}),
          mode: Type.Optional(StringEnum(['prompt', 'follow-up', 'steer'] as const)),
          notifyOnComplete: Type.Optional(Type.Boolean()),
          notifyGroup: Type.Optional(Type.String()),
          notifyLabel: Type.Optional(Type.String())
        },
        {additionalProperties: false}
      ),
      async execute(_id, input: any) {
        return asJsonResult(await bridge.sendMessage(sessionId, input));
      }
    });

    register({
      name: 'pi2web_watch_sessions',
      label: 'Watch Sessions',
      description:
        'List, add, or cancel completion notification watches on running sessions without sending a new prompt. Sessions that have cross-agent communication on cannot be watched.',
      promptSnippet: 'List, subscribe, or cancel completion watches on sessions',
      parameters: Type.Object(
        {
          action: StringEnum(['list', 'watch', 'unwatch'] as const),
          sessionId: Type.Optional(Type.String({description: 'Target session (for watch or unwatch)'})),
          watchId: Type.Optional(Type.String({description: 'Specific watchId to cancel (for unwatch)'})),
          group: Type.Optional(Type.String({description: 'Optional barrier group name (for watch)'})),
          label: Type.Optional(Type.String({description: 'Optional short label (for watch)'}))
        },
        {additionalProperties: false}
      ),
      async execute(_id, input: any) {
        return asJsonResult(bridge.watchSessions(sessionId, input));
      }
    });

    register({
      name: 'pi2web_control_session',
      label: 'Control Session',
      description:
        'Control an open session: rename, set_model, set_thinking, pause (safe pause before next LLM call), cancel_pause, abort, stop (unload from memory), or archive (only when idle/unloaded). Sessions that have cross-agent communication on cannot be controlled.',
      promptSnippet: 'Rename, change model/thinking, pause, abort, stop, or archive a session',
      parameters: Type.Object(
        {
          sessionId: Type.String({minLength: 1}),
          action: StringEnum([
            'rename',
            'set_model',
            'set_thinking',
            'pause',
            'cancel_pause',
            'abort',
            'stop',
            'archive'
          ] as const),
          sessionName: Type.Optional(Type.String()),
          provider: Type.Optional(Type.String()),
          modelId: Type.Optional(Type.String()),
          thinkingLevel: Type.Optional(Type.String())
        },
        {additionalProperties: false}
      ),
      async execute(_id, input: any) {
        return asJsonResult(
          await bridge.controlSession(sessionId, {
            ...input,
            action: input.action as ControlSessionAction
          })
        );
      }
    });

    // ---- Scheduled task management tools ----

    register({
      name: 'pi2web_list_schedules',
      label: 'List Scheduled Tasks',
      description:
        'List configured scheduled tasks and optionally recent run records (with archived output file paths).',
      promptSnippet: 'List scheduled tasks and recent run history',
      parameters: Type.Object(
        {
          taskId: Type.Optional(Type.String({description: 'Filter run history to one taskId'})),
          includeRuns: Type.Optional(
            Type.Boolean({description: 'Include recent run history (default true)'})
          ),
          runLimit: Type.Optional(Type.Integer({minimum: 1, maximum: 100}))
        },
        {additionalProperties: false}
      ),
      async execute(_id, input: any) {
        const tasks = bridge.listSchedules();
        const includeRuns = input?.includeRuns !== false;
        const runs = includeRuns ? bridge.listScheduleRuns(input?.taskId, input?.runLimit ?? 20) : undefined;
        return asJsonResult({tasks, ...(runs ? {runs} : {})});
      }
    });

    register({
      name: 'pi2web_create_schedule',
      label: 'Create Scheduled Task',
      description:
        'Create a scheduled task that periodically starts a fresh, empty-context session with a fixed prompt and archives every run under its own history directory (runs/, latest.md, optional memory.md).',
      promptSnippet: 'Create a recurring or one-shot scheduled task',
      parameters: Type.Object(
        {
          name: Type.String({minLength: 1, maxLength: 120}),
          scheduleKind: StringEnum(['cron', 'interval', 'once'] as const),
          scheduleExpr: Type.String({
            minLength: 1,
            description: '5-field local cron ("0 9 * * 1-5"), interval ("30m", "6h", "1d"), or ISO timestamp'
          }),
          prompt: Type.String({minLength: 1, description: 'Task instructions executed on each fresh run'}),
          enabled: Type.Optional(Type.Boolean({description: 'Default true'})),
          workspaceId: Type.Optional(Type.String()),
          relativeCwd: Type.Optional(Type.String()),
          cwd: Type.Optional(
            Type.String({description: 'Optional workspace directory; omit for standalone task dir'})
          ),
          model: Type.Optional(
            Type.Object(
              {provider: Type.String({minLength: 1}), modelId: Type.String({minLength: 1})},
              {additionalProperties: false}
            )
          ),
          thinkingLevel: Type.Optional(Type.String()),
          templateId: Type.Optional(Type.String()),
          timeoutSeconds: Type.Optional(
            Type.Integer({
              minimum: 0,
              maximum: 86400,
              description: 'Per-run timeout in seconds (default 1800; 0 disables timeout protection)'
            })
          ),
          notifyMode: Type.Optional(StringEnum(['none', 'mail', 'session'] as const)),
          notifySessionId: Type.Optional(
            Type.String({
              description:
                'Session to push each result to when notifyMode="session"; it needs cross-agent communication on (default: yours)'
            })
          )
        },
        {additionalProperties: false}
      ),
      async execute(_id, input: any) {
        return asJsonResult({task: await bridge.createSchedule(sessionId, input)});
      }
    });

    register({
      name: 'pi2web_update_schedule',
      label: 'Update Scheduled Task',
      description:
        'Update an existing scheduled task (enable/disable, edit cron/interval, prompt, model, or notification).',
      promptSnippet: 'Modify, pause, or resume an existing scheduled task',
      parameters: Type.Object(
        {
          id: Type.String({minLength: 1}),
          name: Type.Optional(Type.String({minLength: 1, maxLength: 120})),
          enabled: Type.Optional(Type.Boolean()),
          scheduleKind: Type.Optional(StringEnum(['cron', 'interval', 'once'] as const)),
          scheduleExpr: Type.Optional(Type.String({minLength: 1})),
          prompt: Type.Optional(Type.String({minLength: 1})),
          workspaceId: Type.Optional(Type.String()),
          relativeCwd: Type.Optional(Type.String()),
          cwd: Type.Optional(Type.String()),
          model: Type.Optional(
            Type.Union([
              Type.Null(),
              Type.Object(
                {provider: Type.String({minLength: 1}), modelId: Type.String({minLength: 1})},
                {additionalProperties: false}
              )
            ])
          ),
          thinkingLevel: Type.Optional(Type.Union([Type.Null(), Type.String()])),
          templateId: Type.Optional(Type.Union([Type.Null(), Type.String()])),
          timeoutSeconds: Type.Optional(Type.Integer({minimum: 0, maximum: 86400})),
          notifyMode: Type.Optional(StringEnum(['none', 'mail', 'session'] as const)),
          notifySessionId: Type.Optional(Type.Union([Type.Null(), Type.String()]))
        },
        {additionalProperties: false}
      ),
      async execute(_id, input: any) {
        const {id, ...patch} = input;
        return asJsonResult({task: await bridge.updateSchedule(sessionId, id, patch)});
      }
    });

    register({
      name: 'pi2web_delete_schedule',
      label: 'Delete Scheduled Task',
      description: 'Delete a scheduled task definition (past archived output files on disk are kept).',
      promptSnippet: 'Delete a scheduled task',
      parameters: Type.Object({id: Type.String({minLength: 1})}, {additionalProperties: false}),
      async execute(_id, input: any) {
        return asJsonResult(bridge.deleteSchedule(input.id));
      }
    });

    register({
      name: 'pi2web_run_schedule',
      label: 'Run Scheduled Task Now',
      description: 'Trigger an immediate fresh run of a scheduled task.',
      promptSnippet: 'Run a scheduled task immediately',
      parameters: Type.Object({id: Type.String({minLength: 1})}, {additionalProperties: false}),
      async execute(_id, input: any) {
        return asJsonResult({run: await bridge.runScheduleNow(input.id)});
      }
    });
  };
}
