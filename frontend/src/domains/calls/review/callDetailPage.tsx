import { TabBar } from "@/domains/ui/tabBar";
import { describeError } from "@/domains/feedback/describeError";
import { useEffect, useMemo } from "react";
import { Link, useNavigate, useParams, useSearchParams } from "react-router-dom";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "@/domains/api/client";
import {
  Activity,
  ArrowLeft,
  AudioLines,
  Calendar,
  ChevronLeft,
  ChevronRight,
  Clock,
  FileText,
  MessageSquare,
  Phone,
  RefreshCw,
  Star,
  type IconComponent,
} from "@/domains/ui/icons";
import { SectionTitle } from "@/domains/ui/sectionTitle";
import { Skeleton, TableSkeletonRows } from "@/domains/ui/skeleton";
import { CallReviewSkeleton } from "@/domains/ui/skeleton";
import { useToast } from "@/domains/ui/toast";
import { CallQualityScores, WaveformPlayer, parseAiScores } from "@/domains/calls/rating";
import { EmptyState, HeadCell, ReportCard, ReportTable, StatTiles, TD, TR } from "@/domains/reports/parts";
import { DASH, KeyPointList, callStats, durationText, keyPoints, pointsLabel } from "@/domains/calls/insight";
import { ACTION_KEY_TIP, ActivityTable } from "@/domains/admin/activityTable";
import { useCalls } from "@/domains/calls/data";
import { usePersistedState } from "@/domains/app/persistedState";
import { useReportSettings } from "@/domains/reports/data";
import { callStatusLabel } from "@/domains/calls/disposition";
import { formatMinutes } from "@/domains/reports/data";
import { resolveActivities, timeAgo, useDialerRecords, useRecordActivity } from "@/domains/admin/data";
import { twentyLinks, useTwentyBaseUrl } from "@/domains/twenty/links";
import { Button } from "@/domains/ui/button";
import { Markdown } from "@/domains/ui/markdown";

type Tab = "overview" | "recording" | "ai" | "activity" | "technical";
const TABS: { key: Tab; label: string; icon: IconComponent }[] = [
  { key: "overview", label: "Overview", icon: Phone },
  { key: "recording", label: "Recording", icon: AudioLines },
  { key: "ai", label: "AI Review", icon: Star },
  { key: "activity", label: "Activity", icon: Activity },
  { key: "technical", label: "Technical", icon: FileText },
];

function when(iso?: string | null): string {
  return iso ? new Date(iso).toLocaleString() : DASH;
}



/**
 * Call review: one call from Call History, laid out like Reports and Admin
 * (title pill, stat tiles, tabs, cards with eye tooltips). Its Activity tab
 * uses the Admin activity table for the history of the call and its contact.
 */
export function CallDetailPage() {
  const { callId } = useParams<{ callId: string }>();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const { error: toastError, warning: toastWarning, success } = useToast();
  const { conversationSeconds } = useReportSettings();
  const [tab, setTab] = usePersistedState<Tab>("call-review-tab", "overview");
  // Links like /history/:id?tab=recording open straight on that tab.
  const [params] = useSearchParams();
  useEffect(() => {
    const wanted = params.get("tab");
    if (wanted && TABS.some((t) => t.key === wanted)) setTab(wanted as Tab);
  }, [params, setTab]);

  const { data: call, isLoading } = useQuery<any>({
    queryKey: ["call", callId],
    queryFn: () => api.calls.get(callId ?? ""),
    enabled: !!callId,
    staleTime: 30000,
    refetchInterval: (query) => query.state.data?.transcriptionStatus === "PENDING" ? 5000 : false,
  });

  // Previous / next in the same order as Call History (newest first).
  const { data: calls } = useCalls();
  const ordered = useMemo(
    () => [...(calls ?? [])].sort((a, b) => new Date(b.created_at).getTime() - new Date(a.created_at).getTime()),
    [calls],
  );
  const position = ordered.findIndex((c) => c.id === callId);
  const newer = position > 0 ? ordered[position - 1] : null;
  const older = position >= 0 && position < ordered.length - 1 ? ordered[position + 1] : null;

  const refresh = () => {
    queryClient.invalidateQueries({ queryKey: ["call", callId] });
    queryClient.invalidateQueries({ queryKey: ["calls"] });
    queryClient.invalidateQueries({ queryKey: ["record-activity"] });
    queryClient.invalidateQueries({ queryKey: ["call-tasks", callId] });
    queryClient.invalidateQueries({ queryKey: ["call-transcription", callId] });
  };
  const analyze = useMutation({
    mutationFn: () => api.calls.analyze(callId ?? ""),
    onSuccess: (result) => {
      refresh();
      if (result.taskSync.error) {
        toastWarning("Review saved; task sync incomplete", result.taskSync.error);
      } else {
        success("Analysis complete", result.analysis.tasks?.length
          ? `${result.taskSync.created ?? 0} new follow-up task(s) linked in Twenty.`
          : "The AI review is ready. No explicitly agreed follow-up tasks were found.");
      }
    },
    onError: (err) => toastError("Analysis not run", describeError(err).detail),
  });
  const reconcile = useMutation({
    mutationFn: () => api.calls.reconcile(callId ?? ""),
    onSuccess: (r) => {
      refresh();
      if (r?.attached) success("Recording attached", "Telnyx had a recording for this call.");
      else toastWarning("No recording yet", "Telnyx has no recording for this call yet. Try again in a minute.");
    },
    onError: (err) => toastError("Recording not checked", describeError(err).detail),
  });
  const transcription = useQuery({
    queryKey: ["call-transcription", callId],
    queryFn: () => api.calls.transcription(callId ?? ""),
    enabled: !!call?.telnyxRecordingId,
    refetchInterval: 10000,
  });
  const retryTranscription = useMutation({
    mutationFn: () => api.calls.retryTranscription(callId ?? "", transcription.data?.attemptId ?? null),
    onSuccess: () => success("Transcription saved", "The new transcript is saved. Check the AI review and linked tasks."),
    onError: (err) => toastError("Transcription not completed", describeError(err).detail),
    onSettled: refresh,
  });
  const recoverTranscription = useMutation({
    mutationFn: () => api.calls.recoverTranscription(callId ?? ""),
    onSuccess: () => success("Transcript recovered", "The saved result was restored without another transcription charge."),
    onError: (err) => toastError("Recovery failed", describeError(err).detail),
    onSettled: refresh,
  });

  const { data: lead } = useQuery<any>({
    queryKey: ["lead", call?.agencyLeadId],
    queryFn: () => api.leads.get(call?.agencyLeadId ?? ""),
    enabled: !!call?.agencyLeadId,
    staleTime: Infinity,
  });
  const { data: prospect } = useQuery<any>({
    queryKey: ["prospect", call?.agencyProspectId],
    queryFn: () => api.prospects.get(call?.agencyProspectId ?? ""),
    enabled: !!call?.agencyProspectId,
    staleTime: Infinity,
  });

  const history = useRecordActivity([
    { object: "call", id: call?.id },
    { object: "prospect", id: call?.agencyProspectId },
    { object: "lead", id: call?.agencyLeadId },
  ]);
  const records = useDialerRecords(history.data);
  const events = useMemo(() => resolveActivities(history.data, records), [history.data, records]);

  if (isLoading) return <CallReviewSkeleton />;

  if (!call) {
    return (
      <div className="p-8">
        <EmptyState>
          This call could not be found. It may have been deleted in Twenty.{" "}
          <Link to="/history" className="font-semibold text-[var(--ods-brand-600)] hover:underline">
            Back to Call History
          </Link>
        </EmptyState>
      </div>
    );
  }

  const record = lead ?? prospect;
  const contactHref = call.agencyProspectId ? `/contacts/${call.agencyProspectId}` : call.agencyLeadId ? `/leads/${call.agencyLeadId}` : null;
  const contactName = record ? `${record.first_name ?? ""} ${record.last_name ?? ""}`.trim() || record.company || record.phone : null;
  const agent = call.createdBy?.name || "Unknown";
  const seconds = call.durationSeconds ?? 0;
  const inbound = String(call.direction ?? "").toUpperCase() === "INBOUND";
  const hasAudio = !!(call.telnyxRecordingId || call.recordingUrl);
  const scores = parseAiScores(call.aiScores);
  const points = keyPoints(call.aiKeyPoints);
  const summary = call.aiSummary || call.summary;

  const stats = callStats(call, conversationSeconds);

  const detailRows: [string, React.ReactNode][] = [
    ["Agent", agent],
    [
      "Contact",
      contactHref && contactName ? (
        <Link to={contactHref} className="font-semibold text-[var(--ods-brand-600)] hover:underline">
          {contactName}
        </Link>
      ) : (
        contactName || call.toNumber || DASH
      ),
    ],
    ["Company", record?.company || record?.niche || DASH],
    ["From → To", `${call.fromNumber || DASH} → ${call.toNumber || DASH}`],
    ["Started", when(call.startedAt)],
    ["Ended", when(call.endedAt)],
    ["Talk time", formatMinutes(seconds / 60)],
  ];

  return (
    <div className="flex flex-col h-full min-h-0 overflow-y-auto bg-[var(--ods-bg-secondary)]">
      <div className="px-5 pt-5 pb-3 flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-2 min-w-0">
          <button
            onClick={() => navigate("/history")}
            aria-label="Back to Call History"
            title="Back to Call History"
            className="w-9 h-9 shrink-0 inline-flex items-center justify-center rounded-[8px] border border-[var(--ods-border-strong)] bg-[var(--ods-bg-primary)] text-[var(--ods-text-secondary)] hover:text-[var(--ods-text-primary)] hover:bg-[var(--ods-hover)]"
          >
            <ArrowLeft className="w-4 h-4" />
          </button>
          <SectionTitle
            as="h1"
            title={contactName || call.toNumber || "Call Review"}
            pill={new Date(call.startedAt ?? call.created_at).toLocaleDateString()}
            info={{
              title: "Call Review",
              icon: Phone,
              what: "Everything about one call: outcome, recording, AI review and the history of the call and its contact.",
              use: "Use the arrows on the right to step through Call History.",
            }}
          />
        </div>
        <div className="flex items-center gap-2">
          {position >= 0 && (
            <span className="text-[13px] font-semibold text-[var(--ods-text-secondary)] tabular-nums">
              {position + 1} of {ordered.length}
            </span>
          )}
          <NavButton to={newer ? `/history/${newer.id}` : null} label="Newer call" icon={ChevronLeft} />
          <NavButton to={older ? `/history/${older.id}` : null} label="Older call" icon={ChevronRight} />
        </div>
      </div>

      <div className="px-5">
        <TabBar tabs={TABS.map((t) => (t.key === "activity" && events.length > 0 ? { ...t, badge: events.length } : t))} value={tab} onChange={setTab} />
      </div>

      <div className="p-5 space-y-4">
        <StatTiles stats={stats} />

        {tab === "overview" && (
          <div className="grid grid-cols-1 xl:grid-cols-2 gap-4">
            <ReportCard title="Call Details" unit={inbound ? "Inbound" : "Outbound"} tip={{ title: "Call Details", icon: Phone, what: "Who was on the call, the numbers used, and when it happened." }}>
              <KeyValueTable rows={detailRows} />
            </ReportCard>
            <ReportCard
              title="Summary"
              unit={call.aiSummary ? "AI" : "Notes"}
              tip={{ title: "Summary", icon: FileText, what: "A short recap of the call, written by the AI when available, otherwise the agent's notes." }}
            >
              {summary ? (
                <p className="text-[14px] leading-relaxed text-[var(--ods-text-primary)] whitespace-pre-wrap">{summary}</p>
              ) : (
                <EmptyState>No summary for this call yet.</EmptyState>
              )}
            </ReportCard>
            <ReportCard title="Meeting" unit={call.meetingUrl ? "Booked" : "None"} tip={{ title: "Meeting", icon: Calendar, what: "A meeting booked during this call, if any." }}>
              {call.meetingUrl ? (
                <KeyValueTable
                  rows={[
                    [
                      "Link",
                      <a href={call.meetingUrl} target="_blank" rel="noreferrer" className="font-semibold text-[var(--ods-brand-600)] hover:underline break-all">
                        Open meeting
                      </a>,
                    ],
                    ["Provider", call.meetingProvider ?? DASH],
                    ["When", when(call.meetingAt)],
                    ["Status", call.meetingStatus ? callStatusLabel(call.meetingStatus) : DASH],
                  ]}
                />
              ) : (
                <EmptyState>No meeting was booked from this call.</EmptyState>
              )}
            </ReportCard>
            <ReportCard
              title="Latest Activity"
              unit={history.isLoading ? <Skeleton className="h-3 w-14" /> : `${events.length} events`}
              tip={{ title: "Latest Activity", icon: Activity, what: "The most recent changes to this call and its contact.", key: ACTION_KEY_TIP, use: "The Activity tab has the full history." }}
            >
              <ActivityBody loading={history.isLoading} error={history.error as Error | null} events={events.slice(0, 5)} compact />
            </ReportCard>
          </div>
        )}

        {tab === "recording" && (
          <div className="grid grid-cols-1 xl:grid-cols-2 gap-4">
            <ReportCard
              title="Recording"
              unit={hasAudio ? durationText(seconds) : "Missing"}
              tip={{ title: "Recording", icon: AudioLines, what: "The call audio, streamed through the dialer so the link never expires.", use: "If it is missing, Reconcile asks Telnyx for it again." }}
              aside={
                !hasAudio ? (
                  <button
                    onClick={() => reconcile.mutate()}
                    disabled={reconcile.isPending}
                    className="h-8 px-3 inline-flex items-center gap-2 rounded-md border border-[var(--ods-border-strong)] text-[13px] font-semibold text-[var(--ods-brand-600)] hover:bg-[var(--ods-hover)] disabled:opacity-50"
                  >
                    <RefreshCw className={`w-3.5 h-3.5 ${reconcile.isPending ? "animate-spin" : ""}`} />
                    {reconcile.isPending ? "Checking Telnyx…" : "Reconcile with Telnyx"}
                  </button>
                ) : undefined
              }
            >
              {hasAudio ? (
                <WaveformPlayer src={call.recordingUrl} callId={call.telnyxRecordingId ? call.id : null} seed={call.id} />
              ) : (
                <EmptyState>No recording yet for this call.</EmptyState>
              )}
            </ReportCard>
            <ReportCard
              title="Transcript"
              unit={call.transcriptionStatus ? callStatusLabel(call.transcriptionStatus) : "None"}
              aside={call.telnyxRecordingId ? (
                <Button size="sm" disabled={retryTranscription.isPending || recoverTranscription.isPending || !transcription.data?.canRetry}
                  onClick={() => {
                    if (transcription.data?.canRecover) {
                      recoverTranscription.mutate();
                      return;
                    }
                    if (window.confirm("Run a new Telnyx Nova-3 diarized transcription? This may incur an additional charge. A successful result replaces the saved transcript and refreshes the AI review. Existing tasks are retained.")) {
                      retryTranscription.mutate();
                    }
                  }}>
                  {recoverTranscription.isPending ? "Recovering…" : transcription.data?.canRecover ? "Recover saved transcript" : retryTranscription.isPending ? "Transcribing…" : call.transcript ? "Re-transcribe" : "Retry transcription"}
                </Button>
              ) : undefined}
              tip={{ title: "Transcript", icon: MessageSquare, what: "What was said on the call, transcribed from the recording.", formula: ["Recording", "→", "Transcript", "→", "AI review"] }}
            >
              {transcription.isError && <p role="alert">Could not load transcription status. <button onClick={() => transcription.refetch()}>Retry status</button></p>}
              {call.transcriptionStatus === "FAILED" && (
                <p role="alert">Transcription failed or its result is uncertain. Use Retry transcription to authorize another attempt. Additional charges may apply. Any previous transcript is retained until a new result is saved.</p>
              )}
              {transcription.data && !transcription.data.canRetry && transcription.data.state === "SUBMITTED" && (
                <p>A transcription is in progress. A stalled request can be retried after five minutes.</p>
              )}
              {call.transcript ? (
                <p className="max-h-[420px] overflow-y-auto text-[14px] leading-relaxed text-[var(--ods-text-primary)] whitespace-pre-wrap">{call.transcript}</p>
              ) : (
                <EmptyState>{call.transcriptionStatus === "FAILED"
                  ? "No new transcript was saved."
                  : hasAudio ? "Waiting for the single Telnyx Nova-3 transcription with speaker labels. Analyse uses the saved transcript and does not transcribe again." : "A transcript appears once there is a recording."}</EmptyState>
              )}
            </ReportCard>
          </div>
        )}

        {tab === "ai" && (
          <div className="grid grid-cols-1 xl:grid-cols-2 gap-4">
            <ReportCard
              title="Call Quality"
              unit={scores ? "Scored" : "Not scored"}
              tip={{ title: "Call Quality", icon: Star, what: "Five ratings out of 5, read from the transcript.", use: "Hover a bar for what it measures." }}
              aside={
                call.transcript ? (
                  <button
                    onClick={() => analyze.mutate()}
                    disabled={analyze.isPending}
                    className="h-8 px-3 inline-flex items-center gap-2 rounded-md border border-[var(--ods-border-strong)] text-[13px] font-semibold text-[var(--ods-brand-600)] hover:bg-[var(--ods-hover)] disabled:opacity-50"
                  >
                    <RefreshCw className={`w-3.5 h-3.5 ${analyze.isPending ? "animate-spin" : ""}`} />
                    {analyze.isPending ? "Analyzing…" : scores ? "Re-analyze" : "Analyze this call"}
                  </button>
                ) : undefined
              }
            >
              <CallQualityScores
                scores={scores}
                fallback={<EmptyState>{call.transcript ? "This call has not been analyzed yet." : "Analysis unlocks once a transcript is ready."}</EmptyState>}
              />
            </ReportCard>
            <ReportCard
              title="Key Points"
              unit={pointsLabel(points.length)}
              tip={{ title: "Key Points", icon: FileText, what: "The main things the AI picked out of the conversation." }}
            >
              {points.length ? <KeyPointList points={points} /> : <EmptyState>No key points yet.</EmptyState>}
              {(call.aiModel || call.aiAnalyzedAt || typeof call.aiConfidence === "number") && (
                <div className="mt-4">
                  <KeyValueTable
                    rows={[
                      ["Model", call.aiModel || DASH],
                      ["Analyzed", call.aiAnalyzedAt ? `${when(call.aiAnalyzedAt)} (${timeAgo(call.aiAnalyzedAt)})` : DASH],
                      ["Confidence", typeof call.aiConfidence === "number" ? `${Math.round(call.aiConfidence * 100)}%` : DASH],
                    ]}
                  />
                </div>
              )}
            </ReportCard>
          </div>
        )}

        {(tab === "overview" || tab === "ai" || tab === "activity") && (
          <FollowUpTasks
            callId={call.id}
            hasTranscript={!!call.transcript}
            analyzed={!!call.aiAnalyzedAt}
            syncError={analyze.data?.call?.id === call.id ? analyze.data?.taskSync.error : null}
            analyzing={analyze.isPending}
            onAnalyze={() => analyze.mutate()}
          />
        )}

        {tab === "activity" && (
          <ReportCard
            title="Call & Contact History"
            unit={history.isLoading ? <Skeleton className="h-3 w-14" /> : `${events.length} events`}
            tip={{
              title: "Call & Contact History",
              icon: Activity,
              what: "Every change to this call and to the contact it was made to, newest first. Same table as Admin → Activity Log.",
              key: ACTION_KEY_TIP,
            }}
          >
            <ActivityBody loading={history.isLoading} error={history.error as Error | null} events={events} />
          </ReportCard>
        )}

        {tab === "technical" && (
          <div className="grid grid-cols-1 xl:grid-cols-2 gap-4">
            <ReportCard title="Technical Details" unit="Telnyx" tip={{ title: "Technical Details", icon: Clock, what: "IDs and timestamps from the phone provider, for support and debugging." }}>
              <KeyValueTable
                rows={[
                  ["Call ID", call.id],
                  ["Telnyx call ID", call.telnyxCallId || DASH],
                  ["Telnyx recording ID", call.telnyxRecordingId || DASH],
                  ["Created", when(call.created_at)],
                  ["Last updated", when(call.updated_at)],
                ]}
              />
            </ReportCard>
            <ReportCard
              title="Diagnostics"
              unit={call.debugLog ? "SIP log" : "None"}
              tip={{ title: "Diagnostics", icon: FileText, what: "The connection event trail, kept to troubleshoot failed or dropped calls." }}
            >
              {call.debugLog ? (
                <pre className="max-h-[420px] overflow-y-auto whitespace-pre-wrap text-[12px] text-[var(--ods-text-secondary)]">{call.debugLog.slice(0, 4000)}</pre>
              ) : (
                <EmptyState>No diagnostics were recorded for this call.</EmptyState>
              )}
            </ReportCard>
          </div>
        )}
      </div>
    </div>
  );
}

function FollowUpTasks({ callId, hasTranscript, analyzed, syncError, analyzing, onAnalyze }: {
  callId: string;
  hasTranscript: boolean;
  analyzed: boolean;
  syncError?: string | null;
  analyzing: boolean;
  onAnalyze: () => void;
}) {
  const baseUrl = useTwentyBaseUrl();
  const tasks = useQuery({
    queryKey: ["call-tasks", callId],
    queryFn: () => api.calls.tasks(callId),
    staleTime: 30_000,
  });
  return (
    <section aria-label="Follow-up tasks">
      <ReportCard
        title="Follow-up tasks"
        unit={tasks.data ? `${tasks.data.length} linked in Twenty` : undefined}
        tip={{ title: "Follow-up tasks", icon: Calendar, what: "Native Twenty tasks linked to this call. AI creates tasks only for follow-ups explicitly agreed in the transcript.", use: "Open a task in Twenty to manage its status, owner and due date." }}
        aside={hasTranscript ? <Button size="sm" disabled={analyzing} onClick={onAnalyze}>{analyzing ? "Analyzing…" : analyzed ? "Re-analyze & sync tasks" : "Analyze & create tasks"}</Button> : undefined}
      >
        {syncError && <p role="alert" className="mb-3 text-[13px] text-amber-700">{syncError}</p>}
        {tasks.isLoading ? <Skeleton className="h-16 w-full" /> : tasks.error ? (
          <div role="alert" className="space-y-2 text-[13px] text-red-600">
            <p>Follow-up tasks could not be loaded: {describeError(tasks.error).detail}</p>
            <Button size="sm" onClick={() => void tasks.refetch()}>Retry tasks</Button>
          </div>
        ) : tasks.data?.length ? (
          <ul className="divide-y divide-[var(--ods-border)]">
            {tasks.data.map((task) => (
              <li key={task.id} className="space-y-2 py-3 first:pt-0 last:pb-0">
                <a href={twentyLinks.record(baseUrl, "task", task.id)} target="_blank" rel="noreferrer" className="text-[14px] font-semibold text-[var(--ods-brand-600)] hover:underline">{task.title}</a>
                <p className="text-[12px] text-[var(--ods-text-secondary)]">
                  {task.status === "TODO" ? "To do" : task.status.replace(/_/g, " ")}
                  {" · "}{task.dueAt ? `Due ${when(task.dueAt)}` : "No due date"}
                  {" · "}{task.assigneeId ? "Assigned in Twenty" : "Unassigned"}
                </p>
                <div className="flex flex-wrap gap-2 text-[12px]">
                  {task.contacts.length ? task.contacts.map((contact) => (
                    <Link key={`${contact.type}:${contact.id}`} to={contact.type === "prospect" ? `/contacts/${contact.id}` : `/leads/${contact.id}`} className="font-semibold text-[var(--ods-brand-600)] hover:underline">
                      Open linked {contact.type === "prospect" ? "contact" : "lead"}
                    </Link>
                  )) : <span className="text-amber-700">No linked contact. Re-analyze after you link the call to a contact.</span>}
                </div>
                {task.description && <Markdown className="text-[13px] text-[var(--ods-text-secondary)]">{task.description}</Markdown>}
              </li>
            ))}
          </ul>
        ) : (
          <EmptyState>{hasTranscript
            ? "No tasks are linked to this call. Analyze or re-analyze to create follow-ups explicitly agreed in the transcript."
            : "Follow-up tasks can be generated once the call transcript is ready."}</EmptyState>
        )}
      </ReportCard>
    </section>
  );
}

function NavButton({ to, label, icon: Icon }: { to: string | null; label: string; icon: IconComponent }) {
  const cls =
    "w-9 h-9 inline-flex items-center justify-center rounded-[8px] border border-[var(--ods-border-strong)] bg-[var(--ods-bg-primary)] text-[var(--ods-text-secondary)]";
  if (!to) {
    return (
      <span aria-disabled="true" title={label} className={`${cls} opacity-40 cursor-not-allowed`}>
        <Icon className="w-4 h-4" />
      </span>
    );
  }
  return (
    <Link to={to} aria-label={label} title={label} className={`${cls} hover:text-[var(--ods-text-primary)] hover:bg-[var(--ods-hover)]`}>
      <Icon className="w-4 h-4" />
    </Link>
  );
}

/** Label / value rows in the shared report table style. */
function KeyValueTable({ rows }: { rows: [string, React.ReactNode][] }) {
  return (
    <ReportTable>
      <tbody>
        {rows.map(([label, value]) => (
          <tr key={label} className={TR}>
            <HeadCell className="w-[160px]">{label}</HeadCell>
            <td className={`${TD} whitespace-normal break-words`}>{value}</td>
          </tr>
        ))}
      </tbody>
    </ReportTable>
  );
}


function ActivityBody({ loading, error, events, compact = false }: { loading: boolean; error: Error | null; events: ReturnType<typeof resolveActivities>; compact?: boolean }) {
  if (loading) {
    return (
      <ReportTable>
        <tbody>
          <TableSkeletonRows rows={compact ? 5 : 8} columns={compact ? 4 : 5} bordered />
        </tbody>
      </ReportTable>
    );
  }
  if (error) return <EmptyState>Could not load history. {error.message}</EmptyState>;
  if (events.length === 0) return <EmptyState>No recorded changes yet.</EmptyState>;
  return <ActivityTable events={events} compact={compact} />;
}
