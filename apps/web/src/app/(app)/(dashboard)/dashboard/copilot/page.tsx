'use client';

import {
  can,
  type CopilotConversationSummary,
  type CopilotConversationView,
} from '@festpass/shared';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { DraftCard } from '@/components/copilot/draft-card';
import { ToolResult } from '@/components/copilot/tool-result';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { Textarea } from '@/components/ui/input';
import { api } from '@/lib/api';
import { errorMessage } from '@/lib/form-errors';
import { useOrgs } from '@/lib/orgs';
import { useApiData } from '@/lib/use-api-data';

const EXAMPLES = [
  'How many tickets have we sold for each tier?',
  'Which day did we sell the most tickets?',
  'When was the busiest 15 minutes at the gate?',
  'Which colleges did attendees come from?',
  'How did our sponsors do at their booths?',
  'Draft a message telling ticket holders the gates open at 9:30.',
];

const STOPPED: Record<string, string> = {
  max_iterations: 'Stopped at the step limit',
  token_budget: 'Stopped at the token budget',
  timeout: 'Timed out',
  refusal: 'Declined',
};

/** The organizer copilot, for the selected club. It can read through fixed tools and draft, never send. */
export default function CopilotPage() {
  const { current } = useOrgs();
  const orgId = current?.id ?? null;
  const allowed = current ? can(current.role, 'analytics:read') : false;
  const list = useApiData<{ conversations: CopilotConversationSummary[] }>(
    orgId && allowed ? `/orgs/${orgId}/copilot/conversations` : null,
  );
  const [conversation, setConversation] = useState<CopilotConversationView | null>(null);
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const end = useRef<HTMLDivElement>(null);

  // Braces on purpose: newer browsers return a Promise from scrollIntoView, and React would take a
  // returned value for a cleanup function.
  useEffect(() => {
    end.current?.scrollIntoView({ block: 'end' });
  }, [conversation, busy]);

  if (!current) return <p className="text-sm text-muted">Loading…</p>;
  if (!allowed) {
    return <p className="text-sm text-muted">The copilot is for club owners and managers.</p>;
  }

  async function ask(question: string) {
    if (!question.trim() || busy) return;
    setBusy(true);
    setProblem(null);
    try {
      const res = await api.request<{ conversation: CopilotConversationView }>(
        `/orgs/${orgId}/copilot/messages`,
        { method: 'POST', body: { text: question, conversationId: conversation?.id } },
      );
      setConversation(res.conversation);
      setText('');
      list.reload();
    } catch (err) {
      setProblem(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  async function open(id: string) {
    const res = await api.request<{ conversation: CopilotConversationView }>(
      `/orgs/${orgId}/copilot/conversations/${id}`,
    );
    setConversation(res.conversation);
  }

  const submit = (e: FormEvent) => {
    e.preventDefault();
    void ask(text);
  };

  return (
    <div className="grid gap-6 lg:grid-cols-[14rem_1fr]">
      <aside className="flex flex-col gap-2 text-sm">
        <Button variant="secondary" onClick={() => setConversation(null)}>
          New conversation
        </Button>
        {list.data?.conversations.map((c) => (
          <button
            key={c.id}
            onClick={() => void open(c.id)}
            className={`truncate rounded-control px-2 py-1 text-left hover:bg-canvas ${conversation?.id === c.id ? 'bg-brand-50 text-brand-700' : 'text-muted'}`}
          >
            {c.title}
          </button>
        ))}
      </aside>

      <Card className="flex min-h-[60vh] flex-col gap-4">
        <div>
          <h1 className="text-lg font-semibold">Copilot</h1>
          <p className="text-sm text-muted">
            Ask about {current.name}&apos;s events. It reads through fixed, permission-checked
            tools, and can draft an announcement for you to review, but never sends one.
          </p>
        </div>

        <div className="flex flex-1 flex-col gap-4" aria-live="polite">
          {!conversation && (
            <div className="flex flex-wrap gap-2">
              {EXAMPLES.map((q) => (
                <button
                  key={q}
                  onClick={() => void ask(q)}
                  disabled={busy}
                  className="rounded-full border border-line px-3 py-1 text-sm text-muted hover:border-brand-500 hover:text-ink"
                >
                  {q}
                </button>
              ))}
            </div>
          )}
          {conversation?.messages.map((m, i) =>
            m.role === 'user' ? (
              <p
                key={i}
                className="self-end rounded-card bg-brand-600 px-4 py-2 text-sm whitespace-pre-wrap text-white"
              >
                {m.text}
              </p>
            ) : (
              <div key={i} className="flex flex-col gap-2">
                {m.toolCalls.map((call, j) => (
                  <ToolResult key={j} call={call} />
                ))}
                <p className="text-sm whitespace-pre-wrap">{m.text}</p>
                {m.stopped && <p className="text-xs text-muted">{STOPPED[m.stopped]}</p>}
              </div>
            ),
          )}
          {conversation?.drafts.map((d) => (
            <DraftCard
              key={d.id}
              orgId={orgId!}
              conversationId={conversation.id}
              draft={d}
              canSend={can(current.role, 'event:update')}
              onSent={setConversation}
            />
          ))}
          {busy && <p className="text-sm text-muted">Thinking…</p>}
          <div ref={end} />
        </div>

        {problem && (
          <p role="alert" className="text-sm text-danger">
            {problem}
          </p>
        )}
        <form onSubmit={submit} className="flex items-end gap-2">
          <div className="flex-1">
            <Textarea
              label="Your question"
              rows={2}
              value={text}
              maxLength={2000}
              onChange={(e) => setText(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.shiftKey) {
                  e.preventDefault();
                  void ask(text);
                }
              }}
            />
          </div>
          <Button type="submit" loading={busy} disabled={!text.trim()}>
            Ask
          </Button>
        </form>
      </Card>
    </div>
  );
}
