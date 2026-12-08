import {
  AssistantRuntimeProvider, MessagePrimitive, ThreadPrimitive, useExternalStoreRuntime,
} from '@assistant-ui/react';
import type {
  ReasoningMessagePartComponent, TextMessagePartComponent, ThreadMessageLike, ToolCallMessagePartComponent,
} from '@assistant-ui/react';
import { MarkdownTextPrimitive } from '@assistant-ui/react-markdown';
import { useCallback, useEffect, useState } from 'react';
import remarkGfm from 'remark-gfm';

import { api } from './api';
import type { Message, SessionPage } from './api';

const toThreadMessage = (message: Message): ThreadMessageLike => ({
  id: message.id,
  role: message.role,
  ...(message.at ? { createdAt: new Date(message.at) } : {}),
  content: message.parts.map((part) => {
    if (part.type === 'tool') {
      return {
        type: 'tool-call' as const, toolCallId: part.id, toolName: part.name, argsText: part.input,
        result: part.output ?? '(no result recorded)', isError: part.isError ?? false,
      };
    }
    return part;
  }),
});

const MarkdownText: TextMessagePartComponent = () => (
  <MarkdownTextPrimitive remarkPlugins={[remarkGfm]} className="prose prose-stone prose-sm max-w-none break-words prose-pre:bg-stone-900 prose-pre:text-stone-100 prose-code:before:content-none prose-code:after:content-none prose-code:rounded prose-code:bg-stone-200/70 prose-code:px-1 prose-code:font-normal" />
);

const Reasoning: ReasoningMessagePartComponent = ({ text }) => (
  <details className="my-2 rounded-md border border-stone-200 bg-stone-100/60 px-3 py-2 text-xs text-stone-600">
    <summary className="cursor-pointer select-none font-medium">思考过程</summary>
    <div className="mt-2 whitespace-pre-wrap">{text}</div>
  </details>
);

const ToolCard: ToolCallMessagePartComponent = ({ toolName, argsText, result, isError }) => (
  <details className={`my-2 rounded-md border px-3 py-2 text-xs ${isError ? 'border-red-200 bg-red-50' : 'border-stone-200 bg-white'}`}>
    <summary className="cursor-pointer select-none font-mono text-stone-700">
      <span className="mr-2 rounded bg-stone-800 px-1.5 py-0.5 text-[10px] text-white">工具</span>
      {toolName}
      <span className="ml-2 text-stone-400">{argsText.replace(/\s+/g, ' ').slice(0, 90)}</span>
    </summary>
    <div className="mt-2 space-y-2">
      <pre className="max-h-80 overflow-auto whitespace-pre-wrap rounded bg-stone-900 p-2 text-stone-100">{argsText}</pre>
      <pre className={`max-h-80 overflow-auto whitespace-pre-wrap rounded p-2 ${isError ? 'bg-red-100 text-red-900' : 'bg-stone-100 text-stone-800'}`}>{String(result)}</pre>
    </div>
  </details>
);

const UserMessage = () => (
  <MessagePrimitive.Root className="flex justify-end py-3">
    <div className="max-h-96 max-w-[80%] overflow-y-auto whitespace-pre-wrap break-words rounded-2xl bg-stone-800 px-4 py-2.5 text-sm text-stone-50">
      <MessagePrimitive.Parts />
    </div>
  </MessagePrimitive.Root>
);

const AssistantMessage = () => (
  <MessagePrimitive.Root className="py-3">
    <div className="max-w-[92%] text-sm leading-relaxed">
      <MessagePrimitive.Parts components={{ Text: MarkdownText, Reasoning, tools: { Fallback: ToolCard } }} />
    </div>
  </MessagePrimitive.Root>
);

/** A read-only conversation: assistant-ui renders it, nothing can be sent. */
export function SessionThread({ sessionKey }: { sessionKey: string }) {
  const [messages, setMessages] = useState<Message[]>([]);
  const [start, setStart] = useState(0);
  const [state, setState] = useState<'loading' | 'ready' | string>('loading');

  useEffect(() => {
    let live = true;
    setState('loading');
    api.session(sessionKey).then((page: SessionPage) => {
      if (!live) return;
      setMessages(page.messages);
      setStart(page.start);
      setState('ready');
    }, (error: Error) => live && setState(error.message));
    return () => { live = false; };
  }, [sessionKey]);

  const onLoadEarlier = useCallback(async () => {
    const page = await api.session(sessionKey, start);
    setMessages((shown) => [...page.messages, ...shown]);
    setStart(page.start);
  }, [sessionKey, start]);

  const runtime = useExternalStoreRuntime<Message>({
    messages,
    convertMessage: toThreadMessage,
    isRunning: false,
    isDisabled: true,
    hasEarlier: start > 0,
    onLoadEarlier,
    onNew: async () => { throw new Error('this panel is read-only'); },
  });

  if (state === 'loading') return <div className="p-8 text-sm text-stone-400">加载中…</div>;
  if (state !== 'ready') return <div className="p-8 text-sm text-red-600">{state}</div>;

  return (
    <AssistantRuntimeProvider runtime={runtime}>
      <ThreadPrimitive.Root className="flex h-full min-h-0 flex-col">
        <ThreadPrimitive.Viewport className="flex-1 overflow-y-auto px-6">
          <div className="mx-auto max-w-3xl pb-16">
            {start > 0 && (
              <div className="flex justify-center py-3">
                <ThreadPrimitive.LoadEarlier className="rounded-full border border-stone-300 bg-white px-3 py-1 text-xs text-stone-600 hover:bg-stone-100">
                  加载更早的 {Math.min(start, 400)} 条（还有 {start} 条）
                </ThreadPrimitive.LoadEarlier>
              </div>
            )}
            {messages.length === 0 && <div className="py-10 text-center text-sm text-stone-400">这个会话没有可显示的消息</div>}
            <ThreadPrimitive.Messages components={{ UserMessage, AssistantMessage }} />
          </div>
        </ThreadPrimitive.Viewport>
      </ThreadPrimitive.Root>
    </AssistantRuntimeProvider>
  );
}
