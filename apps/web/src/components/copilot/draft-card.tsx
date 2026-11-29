'use client';

import type { CopilotConversationView, CopilotDraft } from '@festpass/shared';
import { useState } from 'react';
import { Button } from '@/components/ui/button';
import { ConfirmDialog } from '@/components/ui/dialog';
import { Input, Textarea } from '@/components/ui/input';
import { api } from '@/lib/api';
import { formatDateTime } from '@/lib/dates';

const AUDIENCE: Record<CopilotDraft['audience'], string> = {
  ticket_holders: 'ticket holders',
  checked_in: 'ticket holders who came in',
  not_checked_in: "ticket holders who haven't come in",
};

/**
 * A draft the copilot wrote. Nothing has been sent: the organizer can edit it, and only pressing Send
 * (and confirming) asks the API to queue the email. What is sent is exactly what is in these fields.
 */
export function DraftCard({
  orgId,
  conversationId,
  draft,
  canSend,
  onSent,
}: {
  orgId: string;
  conversationId: string;
  draft: CopilotDraft;
  canSend: boolean;
  onSent: (conversation: CopilotConversationView) => void;
}) {
  const [subject, setSubject] = useState(draft.subject);
  const [body, setBody] = useState(draft.body);
  const [confirming, setConfirming] = useState(false);
  const sent = draft.status === 'sent';

  return (
    <div className="flex flex-col gap-3 rounded-control border border-brand-100 bg-brand-50/40 p-4">
      <p className="text-xs font-medium text-brand-700">
        {sent
          ? `Sent ${draft.sentAt ? formatDateTime(draft.sentAt) : ''} to ${draft.recipientCount} ${AUDIENCE[draft.audience]}`
          : `Draft, not sent · for ${draft.recipientCount} ${AUDIENCE[draft.audience]} of ${draft.eventTitle}`}
      </p>
      <Input
        label="Subject"
        value={subject}
        disabled={sent}
        maxLength={150}
        onChange={(e) => setSubject(e.target.value)}
      />
      <Textarea
        label="Message"
        value={body}
        disabled={sent}
        rows={5}
        maxLength={5000}
        onChange={(e) => setBody(e.target.value)}
      />
      {!sent && canSend && (
        <Button
          className="self-start"
          onClick={() => setConfirming(true)}
          disabled={!subject.trim() || !body.trim()}
        >
          Send…
        </Button>
      )}
      {!sent && !canSend && (
        <p className="text-xs text-muted">Only owners and managers can send announcements.</p>
      )}
      <ConfirmDialog
        open={confirming}
        title="Send this announcement?"
        confirmLabel={`Send to ${draft.recipientCount}`}
        onClose={() => setConfirming(false)}
        onConfirm={async () => {
          const { conversation } = await api.request<{ conversation: CopilotConversationView }>(
            `/orgs/${orgId}/copilot/drafts/${draft.id}/send`,
            { method: 'POST', body: { conversationId, subject, body } },
          );
          setConfirming(false);
          onSent(conversation);
        }}
      >
        It goes by email to {draft.recipientCount} {AUDIENCE[draft.audience]} of {draft.eventTitle},
        and can&apos;t be undone.
      </ConfirmDialog>
    </div>
  );
}
