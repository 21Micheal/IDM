/**
 * FormDetailPage
 *
 * Dedicated, full-page experience for a single Form (a "built"-template
 * document). This is the Forms-area counterpart to the form-handling branch
 * that currently lives inside DocumentDetailPage — extracted into its own
 * page rather than sharing chrome with the generic document workspace, since
 * forms have their own lifecycle (fill → submit → approve → retire) that
 * doesn't need the general document tabs (Relationships, Security, file
 * versions as "documents", etc.).
 *
 * Scope note: this first pass reuses the same mutations/permission rules as
 * DocumentDetailPage's form branch (canEditForm, formHasConditionalEditability,
 * isApprovalLockedStatus, isFinalFormProcessStep) so behaviour matches exactly.
 * Relationships/Security/side-by-side-compare tabs were intentionally left out
 * of the Forms detail page — they're generic-document concepts. If any of that
 * turns out to matter for forms too, say so and it can be ported over.
 */

import { Suspense, useCallback, useEffect, useRef, useState, useMemo } from "react";
import { extractApiError } from "@/lib/apiError";
import { useParams, useNavigate, useLocation, useSearchParams, Link } from "react-router-dom";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { documentsAPI, sunsystemsAPI, workflowAPI, type JournalPosting } from "@/services/api";
import TemplateForm, { hasVisibleEditableSection, hasVisibleRetirementEditSection, pastDateFieldLabels, requiredFieldLabels } from "@/components/templates/TemplateForm";
import TravelPolicyNoticeModal from "@/components/templates/TravelPolicyNoticeModal";
import { useFormDraftAutosave } from "@/hooks/useFormDraftAutosave";
import PrintableRequisition from "@/components/templates/PrintableRequisition";
import BudgetBanner from "@/components/templates/BudgetBanner";
import JournalPostingCard from "@/components/templates/JournalPostingCard";
import JournalPayloadModal from "@/components/templates/JournalPayloadModal";
import { ApprovalStagesTable } from "@/components/workflow/ApprovalStagesTable";
import WorkflowActionPanel from "@/components/workflow/WorkflowActionPanel";
import { WorkflowVisualizer } from "@/components/notifications/workflow-visualizer";
import { loadWorkflowData } from "@/components/notifications/workflow-data";
import { format } from "date-fns";
import {
  ArrowLeft, Send, Loader2, Edit2, Info, FileCode, Eye, EyeOff, Check, X, Save,
  MessageSquare, Download, AlertTriangle, ShieldCheck, PanelRightOpen, PanelRightClose,
  TrendingUp, TrendingDown, CheckCircle2, XCircle, Printer, RefreshCw, Trash2, ListChecks,
  ExternalLink,
} from "lucide-react";
import { toast } from "@/components/ui/vault-toast";
import { useAuthStore } from "@/store/authStore";
import { cn } from "@/lib/utils";
import { QUERY_SHORT_STALE } from "@/lib/reactQueryDefaults";
import { requisitionStartDate } from "@/lib/requisitionDates";
import { isKnownOperator, matchOperator } from "@/lib/ruleOperators";
import { WorkspaceCommandBar } from "@/components/shared/WorkspaceCommandBar";
import SignaturePlacementModal, {
  FormTargetField,
  SignaturePlacementResult,
} from "@/components/signatures/SignaturePlacementModal";
import InvoiceAttachmentsPanel from "@/components/templates/InvoiceAttachmentsPanel";
import LpoPdfPreview from "@/components/documents/LpoPdfPreview";
import CustomListbox from "@/components/ui/CustomListbox";

/** Imprest request journals use stages 20000–29999; LPO POs use 1000–19999. */
function isImprestRequestPostingStage(stage: number) {
  return stage >= 20000 && stage < 30000;
}
function isLpoPurchaseOrderStage(stage: number) {
  return stage >= 1000 && stage < 20000;
}

function hasSignatureValueForRole(values: unknown, roleMarkers: string[], sections: unknown = []) {
  const matchingKeys = new Set<string>();
  const collectFields = (value: unknown) => {
    if (Array.isArray(value)) {
      value.forEach(collectFields);
      return;
    }
    if (!value || typeof value !== "object") return;
    const field = value as Record<string, unknown>;
    const key = String(field.key ?? field.id ?? "").toLowerCase();
    const label = String(field.label ?? field.name ?? "").toLowerCase();
    const fieldType = String(field.type ?? "").toLowerCase();
    const isSignatureField = fieldType.includes("signature") || label.includes("signature");
    if (isSignatureField && roleMarkers.some((marker) => `${key} ${label}`.includes(marker)) && key) {
      matchingKeys.add(key);
    }
    Object.values(field).forEach(collectFields);
  };
  collectFields(sections);
  const visit = (value: unknown, path = ""): boolean => {
    if (!value || typeof value !== "object") return false;
    if (Array.isArray(value)) return value.some((item, index) => visit(item, `${path}.${index}`));
    return Object.entries(value as Record<string, unknown>).some(([key, child]) => {
      const nextPath = `${path}.${key}`.toLowerCase();
      const matchingFieldKey = [...matchingKeys].some((key) => nextPath.endsWith(`.${key}`));
      if (child && typeof child === "string" && (nextPath.includes("signature") || matchingFieldKey)) {
        const matchesRole = roleMarkers.some((marker) => nextPath.includes(marker)) || matchingFieldKey;
        const looksLikeImage = child.startsWith("data:image/")
          || (/^https?:\/\//i.test(child) && /\.(png|jpe?g|webp)(\?|$)/i.test(child));
        if (matchesRole && looksLikeImage) return true;
      }
      return visit(child, nextPath);
    });
  };
  return visit(values);
}

function postingGateErrorSummary(postings: JournalPosting[]): string {
  const failed = postings.filter((p) => p.status === "failed" || p.status === "skipped");
  const first = failed[0];
  if (!first) return "SunSystems did not accept the posting.";
  const detail = (first.error || first.message || "").trim();
  const label = first.stage_label || `Stage ${first.stage}`;
  return detail ? `${label}: ${detail}` : `${label} posting failed.`;
}

function PostingGateOverlay({
  title,
  pendingMessage,
  failedPostings,
  generationError,
  retrying,
  onRetry,
  onDismiss,
}: {
  title: string;
  pendingMessage: string;
  failedPostings: JournalPosting[];
  generationError?: string;
  retrying: boolean;
  onRetry: () => void;
  onDismiss: () => void;
}) {
  const failed = failedPostings.length > 0 && !retrying;
  return (
    <div className="fixed inset-0 z-[200] flex items-start justify-center bg-black/40 px-4 pt-[10vh]">
      <div
        role="alertdialog"
        aria-modal="true"
        aria-labelledby="posting-gate-title"
        className="w-full max-w-md border border-[#C8CDD2] bg-white shadow-2xl"
      >
        <div className="flex items-start gap-3 px-6 pt-5 pb-4">
          {failed || generationError ? (
            <AlertTriangle className="mt-0.5 h-5 w-5 shrink-0 text-red-600" />
          ) : (
            <Loader2 className="mt-0.5 h-5 w-5 shrink-0 animate-spin text-[#287EAD]" />
          )}
          <div className="min-w-0">
            <h2 id="posting-gate-title" className="text-sm font-bold text-[#1F2933]">
              {failed ? "Posting failed" : title}
            </h2>
            <p className="mt-1.5 text-xs leading-relaxed text-[#5E6870]">
              {failed
                ? postingGateErrorSummary(failedPostings)
                : generationError
                  ? generationError
                : retrying
                  ? "Retrying the SunSystems posting…"
                  : pendingMessage}
            </p>
            {failed && (
              <p className="mt-2 text-xs leading-relaxed text-[#5E6870]">
                The workflow stays at this step until posting succeeds. You can retry now, or dismiss — a reminder stays on this form until posting succeeds.
              </p>
            )}
          </div>
        </div>
        {failed && (
          <div className="flex flex-wrap justify-end gap-2 border-t border-[#E8EDF2] bg-[#F8FAFC] px-4 py-3">
            <button
              type="button"
              onClick={onDismiss}
              className="border border-[#C8CDD2] bg-white px-3 py-2 text-xs font-semibold text-[#35434D] hover:bg-[#E9EEF1]"
            >
              Dismiss
            </button>
            <button
              type="button"
              onClick={onRetry}
              className="inline-flex items-center gap-1.5 border border-[#287EAD] bg-[#287EAD] px-3 py-2 text-xs font-semibold text-white hover:bg-[#1E6F99]"
            >
              <RefreshCw className="h-3.5 w-3.5" /> Retry posting
            </button>
          </div>
        )}
        {!failed && generationError && (
          <div className="flex justify-end border-t border-[#E8EDF2] bg-[#F8FAFC] px-4 py-3">
            <button type="button" onClick={onDismiss} className="border border-[#AEB5BB] bg-white px-3 py-2 text-xs font-semibold text-[#1F2933] hover:bg-[#F3F5F6]">Close reminder</button>
          </div>
        )}
      </div>
    </div>
  );
}

/**
 * Compact header reminder when a Request/LPO posting gate is blocked.
 * Lives next to the reference number so it is visible without scrolling;
 * technical error detail stays in the SunSystems panel.
 */
function PostingGateHeaderReminder({
  kind,
  retrying,
  onRetry,
}: {
  kind: "imprest" | "lpo";
  retrying: boolean;
  onRetry: () => void;
}) {
  return (
    <div className="flex min-w-0 flex-wrap items-center gap-2" role="status">
      <span className="text-xs font-medium text-red-600">
        {kind === "lpo"
          ? "Later LPO approvals wait until this posting succeeds and the LPO is generated."
          : "The workflow advances only after this posting succeeds."}
      </span>
      <button
        type="button"
        disabled={retrying}
        onClick={onRetry}
        className="inline-flex shrink-0 items-center gap-1 border border-red-600 px-2 py-0.5 text-[11px] font-semibold text-red-600 hover:bg-red-50 disabled:opacity-60"
      >
        {retrying ? <Loader2 className="h-3 w-3 animate-spin" /> : <RefreshCw className="h-3 w-3" />}
        {retrying ? "Retrying…" : "Retry posting"}
      </button>
    </div>
  );
}

const AUDIT_PAGE_SIZE = 5;

function normalizeApiFileUrl(url?: string | null): string | undefined {
  if (!url) return undefined;
  try {
    const parsed = new URL(url, window.location.origin);
    // The API may build absolute file links using its internal Docker service
    // name (for example, http://backend:8000). Browser clients must use the
    // public origin serving this page, which proxies /api/ to the backend.
    if (parsed.pathname.startsWith("/api/")) {
      return new URL(`${parsed.pathname}${parsed.search}${parsed.hash}`, window.location.origin).toString();
    }
  } catch {
    // Keep non-API and malformed URLs unchanged so callers can report errors.
  }
  return url;
}

function isApprovalLockedStatus(status?: string): boolean {
  return ["pending_approval", "request_pending", "retirement_pending", "requisition_pending", "rfq_pending", "lpo_pending", "on_hold"].includes(status || "");
}

function isWorkflowActiveOrCompleted(status?: string): boolean {
  return isApprovalLockedStatus(status) || ["approved", "request_approved", "requisition_approved", "rfq_approved", "lpo_approved", "retirement_approved", "fully_approved"].includes(status || "");
}

function isFinalFormProcessStep(step?: string): boolean {
  return ["retirement_approved", "fully_approved", "retirement_rejected", "requisition_rejected", "rfq_rejected", "lpo_rejected"].includes(step || "");
}

function formatBytes(b: number) {
  if (b < 1024) return `${b} B`;
  if (b < 1024 * 1024) return `${(b / 1024).toFixed(1)} KB`;
  return `${(b / 1024 / 1024).toFixed(1)} MB`;
}

function formatMoney(amount: number, currency?: string) {
  try {
    return new Intl.NumberFormat("en-US", { style: "currency", currency: currency || "KES" }).format(amount);
  } catch {
    return `${currency ?? ""} ${amount.toLocaleString()}`.trim();
  }
}

function getCommandStatusLabel(status: string) {
  return status
    ? status.replace(/_/g, " ").replace(/\b\w/g, (char) => char.toUpperCase())
    : "Unknown";
}

function getCommandStatusClass(status: string) {
  const key = status?.toLowerCase?.().replace(/\s+/g, "_") ?? "";
  if (["approved", "active", "enabled", "completed", "request_approved", "requisition_approved", "rfq_approved", "fully_approved"].includes(key)) {
    return "border-emerald-200 bg-emerald-50 text-emerald-800";
  }
  if (["pending_review", "pending_approval", "on_hold", "returned", "request_pending", "retirement_pending"].includes(key)) {
    return "border-amber-200 bg-amber-50 text-amber-900";
  }
  if (["rejected", "void", "retirement_rejected"].includes(key)) {
    return "border-red-200 bg-red-50 text-red-800";
  }
  if (key === "archived") {
    return "border-sky-200 bg-sky-50 text-sky-800";
  }
  return "border-slate-200 bg-white text-slate-800";
}

/** Mirrors what apps.sunsystems.variance.compute_retirement_variance persists
 * onto metadata.form.retirement_variance (see backend note on the banner
 * below) — kept as a local type since this page reads the raw `doc.metadata`
 * JSON directly rather than through a typed serializer. */
type RetirementVariance = {
  scenario?: "exact" | "under" | "over";
  kind?: "under" | "over" | null;
  amount?: string;
  issued?: string;
  spent?: string;
};

type RetirementReview = {
  outcome: string;
  explanation: string;
  fields: Array<{ label: string; value: string }>;
  infoNotes: string[];
  attachments: string[];
  tables: Array<{
    label: string;
    layout: "rows" | "columns";
    entryLabel: string;
    columns: Array<{ key: string; label: string }>;
    rows: Array<Record<string, string>>;
  }>;
};

function retirementValueIsTrue(value: unknown): boolean {
  if (value === true || value === 1) return true;
  return ["true", "1", "yes", "y", "on"].includes(String(value ?? "").trim().toLowerCase());
}

function retirementComparableValue(value: unknown): string {
  if (typeof value === "boolean") return value ? "true" : "false";
  const normalized = String(value ?? "").trim().toLowerCase();
  if (["true", "1", "yes", "y", "on"].includes(normalized)) return "true";
  if (["false", "0", "no", "n", "off"].includes(normalized)) return "false";
  return String(value ?? "");
}

function retirementDisplayValue(value: unknown): string {
  if (value == null || value === "") return "";
  if (typeof value === "boolean") return value ? "Yes" : "No";
  if (typeof File !== "undefined" && value instanceof File) return value.name;
  if (Array.isArray(value)) return value.map(retirementDisplayValue).filter(Boolean).join(", ");
  if (typeof value === "object") {
    const record = value as Record<string, unknown>;
    const nested = record.file ?? record.attachment;
    if (nested && nested !== value) return retirementDisplayValue(nested);
    return String(record.name ?? record.file_name ?? record.filename ?? record.label ?? record.reference ?? "Attachment");
  }
  return String(value);
}

function retirementRuleMatches(rule: unknown, values: Record<string, unknown>, fields: Array<Record<string, any>>, processStep: string): boolean {
  if (!rule || typeof rule !== "object") return true;
  const ruleRecord = rule as Record<string, any>;
  const conditions: Array<Record<string, any>> = Array.isArray(ruleRecord.conditions)
    ? ruleRecord.conditions
    : typeof ruleRecord.fieldKey === "string" ? [ruleRecord] : [];
  const nested = Array.isArray(ruleRecord.groups) ? ruleRecord.groups as unknown[] : [];
  const results = conditions.map((condition) => {
    if (condition.source === "user_group") return "true";
    const source = condition.source === "process_step" ? processStep : (() => {
      const referenced = fields.find((field) => field.key === condition.fieldKey || field.id === condition.fieldKey);
      const key = referenced?.key ?? referenced?.id ?? condition.fieldKey;
      const rawValue = values[key];
      // Builder rules can store checkbox comparisons as true/false, Yes/No,
      // or 1/0. Normalize those forms alike so a checked checkbox exposes its
      // conditional table in the confirmation preview too.
      return retirementComparableValue(rawValue);
    })();
    return isKnownOperator(String(condition.operator ?? ""))
      ? matchOperator(String(condition.operator), source, retirementComparableValue(condition.value))
      : true;
  });
  results.push(...nested.map((group) => retirementRuleMatches(group, values, fields, processStep)));
  if (!results.length) return true;
  return ruleRecord.combinator === "or" ? results.some(Boolean) : results.every(Boolean);
}

function buildRetirementReview(sections: unknown[], values: Record<string, unknown>, processStep: string): RetirementReview {
  const sectionRecords = (Array.isArray(sections) ? sections : [])
    .filter((section): section is Record<string, unknown> => Boolean(section) && typeof section === "object");
  const retirementSections = sectionRecords.filter((section) => {
    if (!Array.isArray(section.fields)) return false;
    const sectionFields = section.fields as Array<Record<string, unknown>>;
    return sectionFields.some((field) => {
      if (field?.type === "table" && field.workflowRole === "retirement_expenses") return true;
      const label = String(field?.label ?? "").trim().toLowerCase();
      const key = String(field?.key ?? field?.id ?? "").trim().toLowerCase();
      // Some templates keep the Nil/Refund selectors and the Claim breakdown
      // table in separate sections. Include those sections in the review too.
      return ((field?.type === "checkbox" || field?.type === "boolean" || field?.type === "yes_no")
          && ["nil retirement", "nil settlement", "refund", "claim"].includes(label))
        || (field?.type === "table" && /retirement|expenditure|expense|refund|claim/.test(`${label} ${key}`));
    });
  });
  const fields = retirementSections.flatMap((section) => Array.isArray(section.fields)
    ? section.fields.filter((field): field is Record<string, any> => Boolean(field) && typeof field === "object")
    : []);
  const isVisible = (field: Record<string, any>) => !field.hidden
    && retirementRuleMatches(field.visibleWhen, values, fields, processStep);
  const read = (field: Record<string, any>) => {
    const key = String(field.key ?? field.id ?? "");
    return key ? values[key] : undefined;
  };
  const findToggle = (labels: string[], keyFragment: string) => fields.find((field) => {
    if (!["checkbox", "boolean", "yes_no"].includes(String(field.type ?? ""))) return false;
    const label = String(field.label ?? "").trim().toLowerCase();
    const key = String(field.key ?? field.id ?? "").toLowerCase();
    return labels.includes(label) || key.includes(keyFragment);
  });
  const exactChoice = findToggle(["nil retirement", "nil settlement"], "exact_retirement");
  const refundChoice = findToggle(["refund"], "refund");
  const claimChoice = findToggle(["claim"], "claim");
  const hasExplicitOutcomeChoices = Boolean(exactChoice || refundChoice || claimChoice);
  const isExact = exactChoice ? retirementValueIsTrue(read(exactChoice)) : false;
  const isRefund = refundChoice ? retirementValueIsTrue(read(refundChoice)) : false;
  const isClaim = claimChoice ? retirementValueIsTrue(read(claimChoice)) : false;
  const outcome = [isExact, isRefund, isClaim].filter(Boolean).length > 1 ? "Multiple outcomes selected"
    : !isExact && !isRefund && !isClaim ? "Outcome not selected"
      : isRefund ? "Refund" : isClaim ? "Claim" : "Nil retirement";
  const explanation = outcome === "Multiple outcomes selected"
    ? "More than one retirement outcome is selected. Return to the form and select only one before submitting."
    : outcome === "Outcome not selected"
      ? "Select one retirement outcome before submitting."
    : outcome === "Nil retirement"
    ? "No refund or extra expense claim is selected. Review the supporting documents before submitting."
    : outcome === "Refund"
      ? "A refund is recorded. Review the amount to be returned and its supporting documents."
      : outcome === "Claim"
        ? "Extra expenses are recorded. Review the expense breakdown and supporting documents."
        : "Review the retirement details below.";

  const reviewFields: Array<{ label: string; value: string }> = [];
  const infoNotes: string[] = [];
  const attachments: string[] = [];
  const tables: RetirementReview["tables"] = [];
  for (const field of fields) {
    const type = String(field.type ?? "");
    const key = String(field.key ?? field.id ?? "");
    const label = String(field.label ?? key);
    const tableIdentity = `${label} ${key}`.toLowerCase();
    const isRefundTable = /refund|under.?spend|under.?expend/.test(tableIdentity);
    const isNilTable = /nil|exact|settlement/.test(tableIdentity);
    const isClaimTable = /claim|extra.?expense|over.?spend|over.?expend|expenditure/.test(tableIdentity)
      || (field.workflowRole === "retirement_expenses" && !isRefundTable && !isNilTable);
    // A selected outcome's table belongs in the confirmation even if its
    // visibility rule uses a legacy checkbox value format. Other scenario
    // tables remain subject to their configured visibility rule.
    const selectedOutcomeTable = type === "table" && (
      (isRefund && isRefundTable)
      || (isClaim && isClaimTable)
      || (isExact && isNilTable)
    );
    if ((field.hidden || (!isVisible(field) && !selectedOutcomeTable))
      || ["heading", "divider", "spacer", "button"].includes(type)) continue;

    if (type === "info") {
      if (outcome === "Nil retirement") {
        const rawNote = retirementDisplayValue(read(field)) || String(field.defaultValue ?? field.helpText ?? "").trim();
        const note = rawNote.replace(/\{\{\s*([^{}]+?)\s*\}\}/g, (token, rawReference: string) => {
          const reference = rawReference.trim();
          const source = fields.find((candidate) => candidate.key === reference || candidate.id === reference);
          return source ? retirementDisplayValue(read(source)) : token;
        });
        if (note) infoNotes.push(note);
      }
      continue;
    }

    if (type === "table") {
      // Old scenario rows can remain in previously saved submissions. Show
      // only the table associated with the selected outcome when a template
      // explicitly offers Nil/Refund/Claim choices.
      if (hasExplicitOutcomeChoices && (
        (isRefundTable && !isRefund)
        || (isClaimTable && !isClaim)
        || (isNilTable && !isExact)
        || (field.workflowRole === "retirement_expenses" && !isRefundTable && !isClaimTable && !isNilTable && !isClaim)
      )) continue;
      const columns = (Array.isArray(field.columns) ? field.columns : [])
        .filter((column: Record<string, any>) => column?.key && !column.hidden)
        .map((column: Record<string, any>) => ({ key: String(column.key), label: String(column.label ?? column.key) }));
      const sourceRows = Array.isArray(values[key]) ? values[key] as Array<Record<string, unknown>> : [];
      const rows = sourceRows.map((row) => columns.reduce((output, column) => {
        const value = retirementDisplayValue(row?.[column.key]);
        if (value) output[column.key] = value;
        return output;
      }, {} as Record<string, string>))
        .filter((row) => Object.keys(row).length > 0);
      tables.push({
        label,
        layout: field.tableLayout === "rows" ? "rows" : "columns",
        entryLabel: String(field.tableEntryLabel ?? "Entry").trim() || "Entry",
        columns,
        rows,
      });
      continue;
    }

    if (["file", "image", "multi_file"].includes(type)) {
      const fileValues = type === "multi_file"
        ? Object.entries(values).filter(([valueKey]) => valueKey.startsWith(`${key}~`)).map(([, value]) => value)
        : [read(field)];
      const names = fileValues.map(retirementDisplayValue).filter(Boolean);
      attachments.push(...names.map((name) => `${label}: ${name}`));
      continue;
    }

    if (type === "checkbox" || type === "boolean" || type === "yes_no") {
      continue;
    }

    // These figures describe returned funds only. A zero or stale value should
    // not imply a refund when the selected outcome is Nil retirement or Claim.
    if (!isRefund && /total amount (spent|to return)(?:\s+copy)?|number of nights spent/i.test(label)) continue;

    const value = retirementDisplayValue(read(field));
    if (value) reviewFields.push({ label, value });
  }

  return { outcome, explanation, fields: reviewFields, infoNotes, attachments, tables };
}

function NonFormDocumentViewer({ doc }: { doc: any }) {
  const isPaymentVoucher = doc?.document_type?.code === "PAYMENT_VOUCHER" || Boolean(doc?.metadata?.payment_voucher);
  const pvKind = doc?.metadata?.payment_voucher?.kind;
  const kindBadge = pvKind === "imprest"
    ? "DSA / Imprest Payment Voucher"
    : pvKind === "retirement"
      ? "Retirement Payment Voucher"
      : "Payment Voucher";
  const parentReqId = doc?.metadata?.payment_voucher?.source_document_id || "";
  const parentReqRef = doc?.metadata?.payment_voucher?.source_reference || "";
  const voucherRef = doc?.metadata?.payment_voucher?.journal_reference
    || doc?.metadata?.voucher_reference
    || doc?.reference_number
    || "";
  const hasFile = Boolean(doc?.file);

  const [downloading, setDownloading] = useState(false);

  const previewQuery = useQuery({
    queryKey: ["non-form-doc-pdf", doc?.id],
    queryFn: async () => {
      const { data } = await documentsAPI.previewUrl(doc.id);
      return { ...data, url: normalizeApiFileUrl(data.url) ?? data.url };
    },
    enabled: Boolean(doc?.id && hasFile),
    refetchInterval: (query) => (query.state.data?.viewer === "processing" ? 1_500 : false),
  });

  const pdfUrl = previewQuery.data?.viewer === "pdfjs" ? previewQuery.data.url : null;

  const handleDownload = async () => {
    if (!doc?.id) return;
    setDownloading(true);
    try {
      const response = await documentsAPI.downloadAsPdf(doc.id);
      const blobUrl = URL.createObjectURL(new Blob([response.data], { type: "application/pdf" }));
      const link = document.createElement("a");
      link.href = blobUrl;
      const filename = (doc.title || doc.reference_number || (isPaymentVoucher ? `Payment_Voucher_${voucherRef}` : "Document")).replace(/\s+/g, "_");
      link.download = `${filename}.pdf`;
      document.body.appendChild(link);
      link.click();
      link.remove();
      window.setTimeout(() => URL.revokeObjectURL(blobUrl), 1_000);
    } catch {
      toast.error("Could not download the document. Please check your permissions.");
    } finally {
      setDownloading(false);
    }
  };

  if (!hasFile) {
    return (
      <div className="mx-auto mt-10 max-w-xl border border-[#C8CDD2] bg-white p-8 shadow-sm">
        <div className="flex items-start gap-3">
          <Info className="mt-1 h-6 w-6 text-[#287EAD]" />
          <div>
            <h2 className="text-xl font-semibold text-[#1F2933]">
              {doc.title || "Non-Form Document"}
            </h2>
            <p className="mt-2 text-sm text-[#5E6870]">
              This document does not contain an interactive requisition form.
            </p>
          </div>
        </div>
        <div className="mt-6 flex gap-3">
          <Link
            to="/list"
            className="inline-flex items-center gap-2 border border-[#C8CDD2] bg-white px-4 py-2 text-sm font-semibold text-[#1F2933] hover:bg-[#F5F7F8]"
          >
            <ArrowLeft className="h-4 w-4" /> Back to Requisitions
          </Link>
          <Link
            to="/reports"
            className="inline-flex items-center gap-2 border border-[#C8CDD2] bg-white px-4 py-2 text-sm font-semibold text-[#1F2933] hover:bg-[#F5F7F8]"
          >
            Go to Reports
          </Link>
        </div>
      </div>
    );
  }

  return (
    <div className="min-h-screen bg-[#F5F7F8] flex flex-col">
      {/* Top Banner */}
      <div className="border-b border-[#C8CDD2] bg-[#0A4D68] px-4 py-3 sm:px-6 text-white shadow-sm">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div className="min-w-0">
            <div className="flex items-center gap-2">
              <span className="bg-[#287EAD] text-white text-[11px] font-bold px-2 py-0.5 tracking-wider uppercase">
                {isPaymentVoucher ? kindBadge : doc.document_type?.name || "Document"}
              </span>
              {voucherRef && (
                <span className="font-mono text-xs font-semibold text-[#C5E6F5]">
                  Ref: {voucherRef}
                </span>
              )}
            </div>
            <h1 className="mt-1 truncate text-base sm:text-lg font-bold text-white">
              {doc.title || (isPaymentVoucher ? `Payment Voucher — ${voucherRef}` : doc.reference_number)}
            </h1>
            {parentReqRef && (
              <p className="text-xs text-white/80">
                Associated with Requisition: <span className="font-mono font-medium">{parentReqRef}</span>
              </p>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <Link
              to="/list"
              className="inline-flex items-center gap-1.5 border border-white/30 bg-white/10 px-3 py-1.5 text-xs font-semibold text-white hover:bg-white/20 transition-colors"
            >
              <ArrowLeft className="h-3.5 w-3.5" /> Requisitions
            </Link>
            <Link
              to="/reports"
              className="inline-flex items-center gap-1.5 border border-white/30 bg-white/10 px-3 py-1.5 text-xs font-semibold text-white hover:bg-white/20 transition-colors"
            >
              Reports
            </Link>
            {parentReqId && (
              <Link
                to={`/${parentReqId}`}
                className="inline-flex items-center gap-1.5 border border-[#C5E6F5] bg-[#C5E6F5] px-3 py-1.5 text-xs font-semibold text-[#0A4D68] hover:bg-[#b2dff2] transition-colors"
              >
                <ExternalLink className="h-3.5 w-3.5" /> Open Requisition Form
              </Link>
            )}
            <button
              type="button"
              onClick={() => void handleDownload()}
              disabled={downloading}
              className="inline-flex items-center gap-1.5 border border-emerald-600 bg-emerald-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-emerald-700 transition-colors disabled:opacity-50"
            >
              {downloading ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Download className="h-3.5 w-3.5" />}
              {downloading ? "Downloading…" : "Download PDF"}
            </button>
          </div>
        </div>
      </div>

      {/* Main Document Viewer */}
      <div className="flex-1 p-4 sm:p-6 max-w-6xl w-full mx-auto flex flex-col">
        <div className="flex-1 bg-white border border-[#C8CDD2] shadow-sm flex flex-col min-h-[75vh]">
          {pdfUrl ? (
            <LpoPdfPreview
              url={pdfUrl}
              title={doc.title || "Document"}
              canPrint={true}
              onPrint={() => documentsAPI.filePrintEvent(doc.id).then(() => undefined)}
            />
          ) : previewQuery.isError || previewQuery.data?.preview_status === "failed" ? (
            <div className="flex flex-1 flex-col items-center justify-center gap-3 p-8 text-center text-sm text-[#5E6870]">
              <p>{previewQuery.data?.preview_error || "Could not load the document PDF preview."}</p>
              <button
                type="button"
                onClick={() => void previewQuery.refetch()}
                className="border border-[#AEB5BB] bg-white px-3 py-2 text-xs font-semibold text-[#1F2933] hover:bg-[#F5F7F8]"
              >
                Retry preview
              </button>
            </div>
          ) : (
            <div className="flex flex-1 flex-col items-center justify-center gap-3 p-8 text-center text-sm text-[#46545E]">
              <Loader2 className="h-8 w-8 animate-spin text-[#287EAD]" />
              <p>Loading document preview…</p>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

type TabId = "workflow" | "details" | "history" | "comments" | "audit";

export default function FormDetailPage() {
  const { id } = useParams<{ id: string }>();
  const navigate = useNavigate();
  const location = useLocation();
  const [searchParams] = useSearchParams();
  const qc = useQueryClient();
  const user = useAuthStore((s) => s.user);

  const [activeTab, setActiveTab] = useState<TabId>(() =>
    searchParams.get("tab") === "audit" ? "audit" : "workflow",
  );
  const [detailsOpen, setDetailsOpen] = useState(false);
  const [procurementDiagnosticsOpen, setProcurementDiagnosticsOpen] = useState(false);
  const [formEditing, setFormEditing] = useState(false);
  const [retirementConfirmOpen, setRetirementConfirmOpen] = useState(false);
  const [duplicateDateNotice, setDuplicateDateNotice] = useState<{
    travel_date: string;
    matches: Array<{ reference_number: string; date: string }>;
  } | null>(null);
  const [travelPolicyNotice, setTravelPolicyNotice] = useState<string | null>(null);
  const duplicateNoticeDismissedDate = useRef("");
  const duplicateNoticeObservedDate = useRef("");
  const retirementFormRef = useRef<HTMLDivElement>(null);
  const dismissDuplicateNoticeForFeedback = () => {
    if (duplicateDateNotice?.travel_date) {
      duplicateNoticeDismissedDate.current = duplicateDateNotice.travel_date;
    }
    setDuplicateDateNotice(null);
  };
  const [reworkResubmitted, setReworkResubmitted] = useState(false);
  const [formValues, setFormValues] = useState<Record<string, unknown>>({});
  const formDirtyRef = useRef(false);
  const [formIsDirty, setFormIsDirty] = useState(false);
  const [showJournalXml, setShowJournalXml] = useState(false);
  const [comment, setComment] = useState("");
  const [auditPage, setAuditPage] = useState(1);
  const navigationState = location.state as {
    workflowActionCompleted?: boolean;
    workflowAction?: string;
    awaitLpo?: boolean;
  } | null;
  const [workflowCompletionAction, setWorkflowCompletionAction] = useState(
    navigationState?.workflowAction ?? "approve",
  );
  const [workflowActionCompleted, setWorkflowActionCompleted] = useState(
    Boolean(navigationState?.workflowActionCompleted && !navigationState?.awaitLpo),
  );
  const [awaitingLpo, setAwaitingLpo] = useState(
    Boolean(navigationState?.awaitLpo),
  );
  // Completion/gate flags are only for this navigation. React Router stores
  // location state in browser history, so clear it after initializing local
  // state or a refresh/reopen in this browser can replay a stale overlay.
  useEffect(() => {
    if (!navigationState?.workflowActionCompleted && !navigationState?.awaitLpo) return;
    navigate(`${location.pathname}${location.search}${location.hash}`, { replace: true, state: null });
  }, [location.hash, location.pathname, location.search, navigate, navigationState?.awaitLpo, navigationState?.workflowActionCompleted]);
  const [awaitingImprestPostSince, setAwaitingImprestPostSince] = useState(0);
  const [awaitingPaymentVoucher, setAwaitingPaymentVoucher] = useState(false);
  const [paymentVoucherGateDismissed, setPaymentVoucherGateDismissed] = useState(false);
  const [gateRetrying, setGateRetrying] = useState(false);
  const [isSigningOpen, setIsSigningOpen] = useState(false);
  const [targetSignatureField, setTargetSignatureField] = useState<string | null>(null);
  const taskPanelRef = useRef<HTMLDivElement>(null);

  // Required fields that failed the last save/submit attempt. Kept in state
  // (not just a toast) so a long list stays on screen while it's being fixed.
  const [missingFields, setMissingFields] = useState<string[]>([]);

  const awaitingPostingGate = awaitingLpo || awaitingImprestPostSince > 0 || awaitingPaymentVoucher;

  const { data: doc, isLoading, dataUpdatedAt: formDataUpdatedAt } = useQuery<any>({
    queryKey: ["form", id],
    queryFn: () => documentsAPI.get(id!).then((r) => r.data),
    enabled: !!id && (!workflowActionCompleted || awaitingPostingGate),
    ...QUERY_SHORT_STALE,
    // Fast-poll while an overlay is open or the Request posting gate is held,
    // so a successful retry clears the persistent reminder promptly.
    refetchInterval: (query) => {
      if (awaitingPostingGate) return 1_000;
      // A completed approver can lose document access as the task moves to
      // another member. The completion overlay is terminal on this page, so
      // stop polling the detail record while it is shown.
      if (workflowActionCompleted) return false;
      const form = (query.state.data as { metadata?: { form?: { imprest_request_workflow_status?: string; payment_voucher_document_id?: string; imprest_payment_voucher_document_id?: string; imprest_payment_voucher_status?: string; retirement_payment_voucher_status?: string; retirement_workflow_status?: string; retirement_variance?: { scenario?: string; kind?: string }; booked_early?: { reconciliation_pending?: boolean } } } } | undefined)
        ?.metadata?.form;
      if (form?.booked_early?.reconciliation_pending) return 2_000;
      if (form?.imprest_payment_voucher_status === "pending" && !form.imprest_payment_voucher_document_id) return 1_500;
      if (String(form?.retirement_workflow_status || "").toLowerCase() === "approved"
        && (["over", "under"].includes(String(form?.retirement_variance?.scenario || "").toLowerCase())
          || ["over", "under"].includes(String(form?.retirement_variance?.kind || "").toLowerCase()))
        && !form?.payment_voucher_document_id
        && String(form?.retirement_payment_voucher_status || "").toLowerCase() !== "failed") return 1_500;
      if (String(form?.imprest_request_workflow_status || "").toLowerCase() === "posting") return 3_000;
      return 8_000;
    },
  });

  const formData = (doc?.metadata as Record<string, any> | undefined)?.form as
    | {
      workflow_type?: string;
      workflow_phase?: string;
      travel_start_date_field?: string;
      template_id?: string;
      sections?: unknown[];
      values?: Record<string, unknown>;
      travel_retirement?: { enabled?: boolean };
      lpo_generation_ready?: boolean;
      lpo_posting_complete?: boolean;
      imprest_request_workflow_status?: string;
      retirement_workflow_status?: string;
      retirement_variance?: RetirementVariance;
      print_config?: Record<string, any>;
      lpo_document_id?: string;
      lpo_reference?: string;
      lpo_documents?: Array<{ id: string; reference?: string; table_key?: string; table_label?: string; posting_stage?: number; prepared?: boolean }>;
      payment_voucher_document_id?: string;
      payment_voucher_reference?: string;
      imprest_payment_voucher_document_id?: string;
      imprest_payment_voucher_reference?: string;
      imprest_payment_voucher_status?: string;
      imprest_payment_voucher_error?: string;
      retirement_payment_voucher_status?: string;
      retirement_payment_voucher_error?: string;
      imprest_request_posting_required_for_lpo?: boolean;
      booked_early?: { reason?: string; blocking_reference?: string; raised_at?: string; reconciliation_pending?: boolean };
    }
    | undefined;

  const duplicateCheckValues = formEditing ? formValues : (formData?.values ?? {});
  const duplicateTravelDate = String(formData?.workflow_type || "").toLowerCase() === "requisition"
    ? requisitionStartDate(formData?.sections ?? [], duplicateCheckValues, formData?.travel_start_date_field)
    : "";
  const { data: duplicateCheck } = useQuery({
    queryKey: ["requisition-travel-date-duplicate", id, duplicateTravelDate],
    queryFn: () => documentsAPI.checkRequisitionDuplicate(id!, duplicateCheckValues).then((response) => response.data),
    enabled: Boolean(
      id
      && formEditing
      && String(doc?.status || "").toLowerCase() === "draft"
      && duplicateTravelDate
      && String(formData?.workflow_type || "").toLowerCase() === "requisition"
      && String(doc?.uploaded_by?.id ?? "") === String(user?.id ?? "")
    ),
    staleTime: 0,
  });

  useEffect(() => {
    if (duplicateNoticeObservedDate.current !== duplicateTravelDate) {
      duplicateNoticeObservedDate.current = duplicateTravelDate;
      duplicateNoticeDismissedDate.current = "";
      setDuplicateDateNotice(null);
    }
    const currentDateCheck = duplicateCheck?.travel_date === duplicateTravelDate ? duplicateCheck : null;
    if (
      formEditing
      && String(doc?.status || "").toLowerCase() === "draft"
      && currentDateCheck?.exists
      && currentDateCheck.travel_date
      && duplicateNoticeDismissedDate.current !== currentDateCheck.travel_date
    ) {
      setDuplicateDateNotice(currentDateCheck);
    }
  }, [formEditing, doc?.status, duplicateTravelDate, duplicateCheck]);

  const formAutosave = useFormDraftAutosave({
    enabled: Boolean(formEditing && formData),
    dirty: formIsDirty,
    templateId: String(formData?.template_id || id || ""),
    existingDocumentId: id,
    title: String(doc?.title || "Form"),
    values: formValues,
    onSaved: () => {
      void qc.invalidateQueries({ queryKey: ["forms"] });
      void qc.invalidateQueries({ queryKey: ["requisitions"] });
      void qc.invalidateQueries({ queryKey: ["retirements"] });
    },
  });
  const markFormDirty = useCallback(() => {
    formDirtyRef.current = true;
    setFormIsDirty(true);
  }, []);

  const imprestPostingGateActive =
    String(formData?.imprest_request_workflow_status || "").toLowerCase() === "posting";
  const workflowPhase = String(
    (formData as { workflow_phase?: string } | undefined)?.workflow_phase
    || doc?.builder_workflow_phase
    || "",
  ).toLowerCase();
  const paymentVoucherId = formData?.payment_voucher_document_id;
  const paymentVoucherReference = formData?.payment_voucher_reference;
  const imprestPaymentVoucherId = formData?.imprest_payment_voucher_document_id;
  const imprestPaymentVoucherReference = formData?.imprest_payment_voucher_reference;
  const retirementVoucherExpected =
    (["over", "under"].includes(String(formData?.retirement_variance?.scenario || "").toLowerCase())
      || ["over", "under"].includes(String(formData?.retirement_variance?.kind || "").toLowerCase()));
  const retirementVoucherPending =
    String(formData?.retirement_workflow_status || "").toLowerCase() === "approved"
    && retirementVoucherExpected
    && !paymentVoucherId;
  const showPaymentVoucherGate = awaitingPaymentVoucher && !paymentVoucherId;
  // PO rows without a generated LPO mean the LPO generation gate is still open.
  // Watch Request/LPO gates after dismiss/reopen so a failed post still surfaces.
  const watchPostingGate = awaitingPostingGate
    || imprestPostingGateActive
    || showPaymentVoucherGate
    || workflowPhase === "lpo";

  const { data: gatePostings = [] } = useQuery({
    queryKey: ["sunsystems-postings", id, "gate"],
    queryFn: () =>
      sunsystemsAPI.getPostings(id!)
        .then((r) => (Array.isArray(r.data) ? r.data : [] as JournalPosting[]))
        .catch(() => [] as JournalPosting[]),
    enabled: Boolean(id && watchPostingGate),
    refetchInterval: (awaitingPostingGate || imprestPostingGateActive || showPaymentVoucherGate) ? 2_000 : 10_000,
    staleTime: 0,
  });

  const failedImprestGatePostings = useMemo(
    () => gatePostings.filter(
      (p) => isImprestRequestPostingStage(p.stage) && (p.status === "failed" || p.status === "skipped"),
    ),
    [gatePostings],
  );
  const failedLpoGatePostings = useMemo(
    () => gatePostings.filter(
      (p) => isLpoPurchaseOrderStage(p.stage) && (p.status === "failed" || p.status === "skipped"),
    ),
    [gatePostings],
  );
  const failedCombinedLpoGatePostings = formData?.imprest_request_posting_required_for_lpo
    ? [...failedLpoGatePostings, ...failedImprestGatePostings]
    : failedLpoGatePostings;
  const failedRetirementGatePostings = useMemo(
    () => gatePostings.filter(
      (p) => Number(p.stage) >= 30_000 && (p.status === "failed" || p.status === "skipped"),
    ),
    [gatePostings],
  );
  const lpoPostingGateActive = useMemo(() => {
    if (formData?.lpo_posting_complete || workflowPhase !== "lpo") return false;
    return gatePostings.some((p) => isLpoPurchaseOrderStage(p.stage));
  }, [gatePostings, formData?.lpo_posting_complete, workflowPhase]);
  // Hide the page banner while the modal overlay is already covering the same
  // failure — otherwise show it whenever the gate is still blocked.
  const showImprestGateBanner = imprestPostingGateActive && failedImprestGatePostings.length > 0
    && awaitingImprestPostSince === 0;
  const showLpoGateBanner = lpoPostingGateActive && failedCombinedLpoGatePostings.length > 0
    && !awaitingLpo;

  const retryGatePostings = useCallback(async (postings: JournalPosting[]) => {
    if (!id || !postings.length || gateRetrying) return;
    setGateRetrying(true);
    try {
      let anyPosted = false;
      let lastFailure: JournalPosting | null = null;
      for (const posting of postings) {
        try {
          const { data: result } = await sunsystemsAPI.retryPosting(id, posting.stage);
          if (result.status === "posted") {
            anyPosted = true;
          } else {
            lastFailure = result;
          }
        } catch (e: any) {
          // Failed retries often return 502 with the updated JournalPosting body.
          const body = e?.response?.data;
          if (body && typeof body === "object" && (body.status || body.error || body.message)) {
            lastFailure = { ...posting, ...body } as JournalPosting;
          } else {
            const detail = body?.detail || e?.message;
            toast.error(typeof detail === "string" ? detail : "Could not retry posting.");
            lastFailure = posting;
          }
        }
      }
      await Promise.all([
        qc.invalidateQueries({ queryKey: ["sunsystems-postings", id] }),
        qc.invalidateQueries({ queryKey: ["form", id] }),
      ]);
      if (lastFailure && !anyPosted) {
        toast.error(postingGateErrorSummary([lastFailure]));
      } else if (anyPosted && lastFailure) {
        toast.error("Some postings still failed. The workflow will advance only after every required posting succeeds.");
      } else if (anyPosted) {
        toast.success("Posting succeeded. Waiting for the workflow to advance…");
      }
    } finally {
      setGateRetrying(false);
    }
  }, [gateRetrying, id, qc]);

  const dismissImprestPostingGate = useCallback(() => {
    setAwaitingImprestPostSince(0);
    setGateRetrying(false);
    toast.info("A reminder stays on this form until posting succeeds. The workflow will not advance yet.");
  }, []);

  const dismissLpoGenerationGate = useCallback(() => {
    setAwaitingLpo(false);
    setGateRetrying(false);
    toast.info("A reminder stays on this form until the purchase order posts and the LPO is generated.");
  }, []);

  useEffect(() => {
    if (!awaitingImprestPostSince || formDataUpdatedAt <= awaitingImprestPostSince) return;
    if (String(formData?.imprest_request_workflow_status || "").toLowerCase() === "posting") return;
    // A failed posting leaves the form status as "posting"; only treat leaving
    // that state as success after the gate has actually resumed.
    setAwaitingImprestPostSince(0);
    setGateRetrying(false);
    setWorkflowActionCompleted(true);
  }, [awaitingImprestPostSince, formDataUpdatedAt, formData?.imprest_request_workflow_status]);
  const generatedLpos = formData?.lpo_documents?.length
    ? formData.lpo_documents
    : formData?.lpo_document_id
      ? [{ id: formData.lpo_document_id, reference: formData.lpo_reference }]
      : [];
  const lpoPostingStages = gatePostings.filter((posting) => isLpoPurchaseOrderStage(posting.stage));
  const imprestRequestPostingStages = gatePostings.filter((posting) => isImprestRequestPostingStage(posting.stage));
  const allLpoFilesReady = lpoPostingStages.length > 0 && lpoPostingStages.every((posting) =>
    posting.status === "posted"
    && generatedLpos.some((lpo) =>
      !lpo.prepared
      && Number(lpo.posting_stage) === Number(posting.stage)
      && Boolean(lpo.reference),
    ),
  );
  const requiredImprestPostingsReady = !formData?.imprest_request_posting_required_for_lpo
    || (imprestRequestPostingStages.length > 0 && imprestRequestPostingStages.every((posting) => posting.status === "posted"));
  // The durable workflow flag is authoritative, with file/posting evidence as
  // a fallback if its metadata refresh lags behind generated LPO documents.
  const lpoGateReady = Boolean(formData?.lpo_posting_complete || (allLpoFilesReady && requiredImprestPostingsReady));
  const [selectedLpoId, setSelectedLpoId] = useState<string | null>(
    (location.state as { selectedLpoId?: string } | null)?.selectedLpoId ?? null,
  );
  const selectedLpo = generatedLpos.find((lpo) => lpo.id === selectedLpoId) || generatedLpos[0];
  const generatedLpoId = selectedLpo?.id;
  const generatedLpoReference = selectedLpo?.reference || formData?.lpo_reference;
  const lpoSetKey = generatedLpos
    .map((lpo) => `${lpo.id}:${lpo.prepared ? "prepared" : "posted"}:${lpo.reference || ""}`)
    .join(",");
  const [lpoModalOpen, setLpoModalOpen] = useState(false);
  const [lpoMinimized, setLpoMinimized] = useState(false);

  useEffect(() => {
    if (!generatedLpos.length) return;
    if (!generatedLpos.some((lpo) => lpo.id === selectedLpoId)) setSelectedLpoId(generatedLpos[0].id);
  }, [lpoSetKey]);

  const preparedLpo = generatedLpos.find((lpo) => lpo.prepared);
  useEffect(() => {
    if (!preparedLpo || formData?.lpo_posting_complete || workflowPhase !== "lpo") return;
    setSelectedLpoId(preparedLpo.id);
    setLpoModalOpen(true);
    setLpoMinimized(false);
  }, [preparedLpo?.id, formData?.lpo_posting_complete, workflowPhase]);

  const lpoPdfQuery = useQuery({
    queryKey: ["lpo-pdf", generatedLpoId],
    queryFn: async () => {
      const { data } = await documentsAPI.previewUrl(generatedLpoId!);
      return { ...data, url: normalizeApiFileUrl(data.url) ?? data.url };
    },
    enabled: Boolean(generatedLpoId),
    refetchInterval: (query) => query.state.data?.viewer === "processing" ? 1_500 : false,
  });
  const lpoDocumentQuery = useQuery({
    queryKey: ["generated-lpo-document", generatedLpoId],
    queryFn: () => documentsAPI.get(generatedLpoId!).then((r) => r.data),
    enabled: Boolean(generatedLpoId),
  });
  const lpoPdfUrl = lpoPdfQuery.data?.viewer === "pdfjs" ? lpoPdfQuery.data.url : null;

  const [paymentVoucherModalOpen, setPaymentVoucherModalOpen] = useState(false);
  const [imprestPaymentVoucherModalOpen, setImprestPaymentVoucherModalOpen] = useState(false);
  useEffect(() => {
    if (retirementVoucherPending && !paymentVoucherGateDismissed) setAwaitingPaymentVoucher(true);
    if (paymentVoucherId && (awaitingPaymentVoucher || paymentVoucherGateDismissed)) {
      setAwaitingPaymentVoucher(false);
      setGateRetrying(false);
      setPaymentVoucherGateDismissed(false);
      setPaymentVoucherModalOpen(true);
      setWorkflowActionCompleted(false);
    }
  }, [awaitingPaymentVoucher, paymentVoucherGateDismissed, paymentVoucherId, retirementVoucherPending]);
  const dismissPaymentVoucherGate = useCallback(() => {
    setAwaitingPaymentVoucher(false);
    setPaymentVoucherGateDismissed(true);
    setGateRetrying(false);
    toast.info("Payment Voucher generation is still in progress. You can open it from the form when it is ready.");
  }, []);
  const paymentVoucherDocumentQuery = useQuery({
    queryKey: ["generated-payment-voucher-document", paymentVoucherId],
    queryFn: () => documentsAPI.get(paymentVoucherId!).then((r) => r.data),
    enabled: Boolean(paymentVoucherId),
  });
  const paymentVoucherPdfQuery = useQuery({
    queryKey: ["payment-voucher-pdf", paymentVoucherId],
    queryFn: async () => {
      const { data } = await documentsAPI.previewUrl(paymentVoucherId!);
      return { ...data, url: normalizeApiFileUrl(data.url) ?? data.url };
    },
    enabled: Boolean(paymentVoucherId && paymentVoucherModalOpen),
    refetchInterval: (query) => query.state.data?.viewer === "processing" ? 1_500 : false,
  });
  const paymentVoucherPdfUrl = paymentVoucherPdfQuery.data?.viewer === "pdfjs"
    ? paymentVoucherPdfQuery.data.url
    : null;
  const imprestPaymentVoucherDocumentQuery = useQuery({
    queryKey: ["generated-imprest-payment-voucher-document", imprestPaymentVoucherId],
    queryFn: () => documentsAPI.get(imprestPaymentVoucherId!).then((r) => r.data),
    enabled: Boolean(imprestPaymentVoucherId),
  });
  const imprestPaymentVoucherPdfQuery = useQuery({
    queryKey: ["imprest-payment-voucher-pdf", imprestPaymentVoucherId],
    queryFn: async () => {
      const { data } = await documentsAPI.previewUrl(imprestPaymentVoucherId!);
      return { ...data, url: normalizeApiFileUrl(data.url) ?? data.url };
    },
    enabled: Boolean(imprestPaymentVoucherId && imprestPaymentVoucherModalOpen),
    refetchInterval: (query) => query.state.data?.viewer === "processing" ? 1_500 : false,
  });
  const imprestPaymentVoucherPdfUrl = imprestPaymentVoucherPdfQuery.data?.viewer === "pdfjs"
    ? imprestPaymentVoucherPdfQuery.data.url
    : null;

  useEffect(() => {
    if (!doc) return;
    const hasAdminAccess = Boolean(user?.has_admin_access);
    const handoffEditorId = doc.metadata?.form?.return_for_rework?.editor_id;
    const hasPreviousApproverHandoff = doc.status === "returned" && Boolean(handoffEditorId);
    const isAssignedReworkEditor = hasPreviousApproverHandoff
      && String(handoffEditorId ?? "") === String(user?.id ?? "");
    const isUnassignedHandoffViewer = hasPreviousApproverHandoff && !isAssignedReworkEditor;
    const canEdit = !isUnassignedHandoffViewer
      && (hasAdminAccess || (doc.permissions ?? []).includes("edit"));
    const returnedForRework = isAssignedReworkEditor || (
      doc.status === "returned"
      && !hasPreviousApproverHandoff
      && doc.uploaded_by?.id === user?.id
    );
    const formProcessStep = isAssignedReworkEditor
      ? doc.metadata?.form?.return_for_rework?.editor_process_step
        ? doc.metadata.form.return_for_rework.editor_process_step
        : doc.builder_process_step || doc.status
      : returnedForRework ? "draft"
        : doc.can_submit_retirement && doc.builder_process_step === "lpo_approved"
          ? "retirement_ready"
          : doc.builder_process_step || doc.status;
    const viewer = {
      groupNames: user?.group_names ?? [],
      isAdmin: Boolean(user?.has_admin_access || user?.is_staff),
      isRetirementSubmitter: Boolean(doc.can_submit_retirement),
      canEditConditionalSections: canEdit,
    };

    // Always sync form values from the server to get attachment descriptors
    // This ensures images show correctly after submission (storage_path instead of filename)
    if (!formEditing) {
      setFormValues({ ...(formData?.values ?? {}) });
    }

    // Post-approval edits are driven by the form's visible/editable rules for
    // this viewer. Drafts and returned forms use the explicit Edit form action.
    const hasConfiguredEditableSection = hasVisibleEditableSection(
      formData?.sections ?? [],
      formData?.values ?? {},
      formProcessStep,
      viewer,
    );
    const isEditableApprovalStep = ["request_approved", "requisition_approved", "rfq_approved", "lpo_approved", "retirement_ready", "retirement_approved"].includes(formProcessStep);
    if (!formEditing && canEdit && (isAssignedReworkEditor || (isEditableApprovalStep && !isFinalFormProcessStep(formProcessStep))) && hasConfiguredEditableSection) {
      setFormValues({ ...(formData?.values ?? {}) });
      formDirtyRef.current = false;
      setFormIsDirty(false);
      setFormEditing(true);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [doc, user, formData?.sections, formData?.values]);

  const { data: myTasks } = useQuery({
    queryKey: ["workflow", "my-tasks"],
    queryFn: () => workflowAPI.myTasks().then((r) => r.data.results ?? r.data),
    enabled: !!id,
    ...QUERY_SHORT_STALE,
  });
  const activeTask = myTasks?.find((t: { document_id: string }) => t.document_id === id);
  const postedLpo = generatedLpos.find((lpo) => !lpo.prepared);
  useEffect(() => {
    // Keep the posting-stage reminder active until the posted LPO itself is
    // available, even if the workflow's completion flag arrived first.
    if (!awaitingLpo || !lpoGateReady || !postedLpo) return;
    setSelectedLpoId(postedLpo.id);
    setLpoModalOpen(true);
    setLpoMinimized(false);
    setAwaitingLpo(false);
    setGateRetrying(false);
    // The last LPO approver must stay on the form to open the generated LPO
    // and payment voucher. This is a successful posting milestone, not a
    // reason to cover the documents with the terminal workflow overlay.
    setWorkflowActionCompleted(false);
    void Promise.all([
      qc.invalidateQueries({ queryKey: ["workflow", "my-tasks"] }),
      qc.invalidateQueries({ queryKey: ["form-workflow", id] }),
      qc.invalidateQueries({ queryKey: ["requisitions"] }),
    ]);
  }, [lpoGateReady, awaitingLpo, postedLpo?.id, lpoSetKey, id, qc]);

  // When the page is opened via an email notification link (?task=<id>),
  // scroll the action panel into view once the approver's task has loaded.
  useEffect(() => {
    if (!searchParams.get("task") || !activeTask) return;
    const el = taskPanelRef.current;
    if (el) el.scrollIntoView({ behavior: "smooth", block: "end" });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeTask]);

  // Approval tasks can arrive after the document query. Enter edit mode when
  // the reviewer's active task resolves; TemplateForm still enforces each
  // section/field's own visibility and editability rules.
  useEffect(() => {
    if (!doc || formEditing || activeTask?.status !== "in_progress") return;
    if (isFinalFormProcessStep(doc.builder_process_step || doc.status)) return;
    const permissions = doc.permissions ?? [];
    const hasEditPermission = Boolean(user?.has_admin_access)
      || permissions.includes("edit")
      || permissions.includes("approve");
    if (!hasEditPermission) return;
    setFormValues({ ...(formData?.values ?? {}) });
    formDirtyRef.current = false;
    setFormIsDirty(false);
    setFormEditing(true);
  }, [doc, activeTask, formEditing, formData?.values, user?.has_admin_access]);

  const { data: workflowData, isLoading: workflowDataLoading } = useQuery({
    queryKey: ["form-workflow", id, formData?.lpo_generation_ready ? "lpo-ready" : "standard", workflowPhase],
    queryFn: () => loadWorkflowData(id!, doc?.builder_workflow_phase),
    // Keep the query enabled during the completion overlay so its one-shot
    // invalidation can refresh the approval table underneath the overlay.
    enabled: !!id && !!doc,
    ...QUERY_SHORT_STALE,
    refetchInterval: (query) => {
      if (workflowActionCompleted) return false;
      if (awaitingLpo) return 1_000;
      return query.state.data?.isActive ? 15_000 : false;
    },
  });
  const workflowStepsCount = workflowData?.steps?.length ?? 0;
  const activeStepName = String(activeTask?.step?.name || "").toLowerCase();
  const activeStepOrder = Number(activeTask?.step?.order || 0);
  const taskWorkflowPhase = String(workflowData?.phase || workflowPhase || doc?.builder_workflow_phase || "").toLowerCase();
  const lpoApprovalWorkflowSteps = (workflowData?.steps ?? []).filter((workflowStep: any) =>
    workflowStep.kind === "task"
    && /^approver-\d+$/.test(workflowStep.id)
    && (!workflowStep.phase || workflowStep.phase === "lpo"),
  );
  const isLastLpoSignatureStep = taskWorkflowPhase === "lpo"
    && activeStepOrder > 0
    && lpoApprovalWorkflowSteps.some((workflowStep: any) => workflowStep.id === `approver-${activeStepOrder}`)
    && !lpoApprovalWorkflowSteps.some((workflowStep: any) => Number(workflowStep.id.slice("approver-".length)) > activeStepOrder);
  const isMappedLpoSignatureStep = taskWorkflowPhase === "lpo"
    && (activeStepName.includes("procurement") || activeStepName.includes("check") || isLastLpoSignatureStep);
  const isMappedImprestRequestSignatureStep = taskWorkflowPhase === "request"
    && (activeStepName.includes("finance") || activeStepName.includes("executive director"));
  const captureMappedSignatureIfMissing = Boolean(
    activeTask
    && activeTask.status === "in_progress"
    && (isMappedLpoSignatureStep || isMappedImprestRequestSignatureStep),
  );
  const mappedSignatureRoleMarkers = activeStepName.includes("finance")
    ? ["finance", "prepared_by"]
    : activeStepName.includes("executive director")
      ? ["executive", "director", "approved_by"]
      : activeStepName.includes("check")
        ? ["check", "checked_by"]
      : isLastLpoSignatureStep
        ? ["executive", "director", "approved_by"]
        : ["procurement", "prepared_by"];
  const hasMappedFormSignature = hasSignatureValueForRole(
    formEditing ? formValues : formData?.values,
    mappedSignatureRoleMarkers,
    formData?.sections,
  );

  // Inspect template schema for signature and date fields
  const detectedFormFields: FormTargetField[] = useMemo(() => {
    const list: FormTargetField[] = [];
    const secList = (formData?.sections ?? []) as Array<{ fields?: Array<Record<string, any>> }>;
    for (const s of secList) {
      for (const f of s.fields ?? []) {
        const k = f.key ?? f.id;
        const label = f.label || k;
        if (/signature|sign|sig/i.test(k) || f.type === "signature") {
          list.push({ key: k, label: `${label} (Signature)`, kind: "signature" });
        } else if (/date/i.test(k) || f.type === "date") {
          list.push({ key: k, label: `${label} (Date)`, kind: "date" });
        } else if (/signer|signed_by|authorizer|requester/i.test(k)) {
          list.push({ key: k, label: `${label} (Name)`, kind: "text" });
        }
      }
    }
    return list;
  }, [formData?.sections]);

  const { data: auditLogs } = useQuery({
    queryKey: ["form-audit", id, auditPage],
    queryFn: () => documentsAPI.auditTrail(id!, { page: auditPage, page_size: AUDIT_PAGE_SIZE }).then((r) => r.data),
    enabled: !!id,
    ...QUERY_SHORT_STALE,
  });

  const refreshRequisitionListings = async () => {
    await qc.invalidateQueries({ queryKey: ["retirements"] });
    await qc.invalidateQueries({ queryKey: ["requisitions"] });
    await qc.fetchQuery({
      queryKey: ["requisitions", "pool"],
      queryFn: () => documentsAPI.list({
        is_form: true,
        requisition_summary: true,
        ordering: "-created_at",
        page: 1,
        page_size: 500,
      }).then((response) => response.data),
      staleTime: 0,
    });
  };

  const submitMutation = useMutation({
    mutationFn: async (options?: { workflowStage?: "requisition" | "rfq" | "lpo" | "retirement"; allowUnreconciledRetirement?: boolean }) => {
      const workflowStage = options?.workflowStage;
      // Always gate submission on required fields (including table columns),
      // even when the form was not dirtied — blank mandatory table cells were
      // previously skipped whenever the user submitted without an edit.
      const valuesToCheck = formEditing ? formValues : (formData?.values ?? {});
      const process = formProcessStep();
      const missing = requiredFieldLabels(formData?.sections ?? [], valuesToCheck, {
        groupNames: user?.group_names ?? [],
        isAdmin: Boolean(user?.has_admin_access || user?.is_staff),
        isRetirementSubmitter,
        canEditConditionalSections: canEditConditionalSections(),
      }, process);
      const pastDates = pastDateFieldLabels(formData?.sections ?? [], valuesToCheck, {
        groupNames: user?.group_names ?? [],
        isAdmin: Boolean(user?.has_admin_access || user?.is_staff),
        isRetirementSubmitter,
        canEditConditionalSections: canEditConditionalSections(),
      }, process);
      if (missing.length || pastDates.length) {
        dismissDuplicateNoticeForFeedback();
        if (!formEditing) {
          setFormValues({ ...(formData?.values ?? {}) });
          formDirtyRef.current = false;
          setFormIsDirty(false);
          setFormEditing(true);
        }
        setMissingFields([...missing, ...pastDates.map((field) => `Past date: ${field}`)]);
        toast.error(
          `${missing.length + pastDates.length} required field${missing.length + pastDates.length === 1 ? "" : "s"} need${missing.length + pastDates.length === 1 ? "s" : ""} attention.`,
        );
        throw new Error("FORM_REQUIRED_FIELDS");
      }
      setMissingFields([]);
      if (formEditing && formDirtyRef.current) {
        // Never advance a workflow with values that exist only in this tab.
        await updateFormMutation.mutateAsync({ suppressSuccessToast: true });
      }
      return documentsAPI.submit(id!, {
        ...(workflowStage ? { workflow_stage: workflowStage } : {}),
        ...(options?.allowUnreconciledRetirement ? { allow_unreconciled_retirement: true } : {}),
      });
    },
    onSuccess: async () => {
      toast.success("Submitted for approval");
      setFormEditing(false);
      formDirtyRef.current = false;
      setFormIsDirty(false);
      const reworkEditorId = doc?.metadata?.form?.return_for_rework?.editor_id;
      const resubmittedByPreviousApprover = doc?.status === "returned"
        && Boolean(reworkEditorId)
        && String(reworkEditorId) === String(user?.id ?? "");
      if (resubmittedByPreviousApprover) {
        setReworkResubmitted(true);
        setWorkflowActionCompleted(false);
      }
      qc.invalidateQueries({ queryKey: ["form", id] });
      qc.invalidateQueries({ queryKey: ["form-workflow", id] });
      qc.invalidateQueries({ queryKey: ["forms"] });
      try {
        await refreshRequisitionListings();
      } catch {
        // The successful submission should remain successful even if the list
        // refresh is temporarily unavailable. The invalidated list will retry
        // when the user returns to it.
        qc.invalidateQueries({ queryKey: ["requisitions"] });
      }
    },
    onError: (err: any) => {
      if (err?.message === "FORM_REQUIRED_FIELDS") return;
      const responseData = err?.response?.data;
      if (responseData?.code === "overdue_retirement_policy") {
        setDuplicateDateNotice(null);
        setTravelPolicyNotice(String(responseData.detail || "Reconciliation for an earlier requisition is still outstanding. Reconcile that requisition before raising another one."));
        return;
      }
      if (responseData?.code === "duplicate_requisition_travel_date") {
        setTravelPolicyNotice(null);
        setDuplicateDateNotice({
          travel_date: String(responseData.travel_date || duplicateTravelDate || ""),
          matches: Array.isArray(responseData.matches) ? responseData.matches : [],
        });
        return;
      }
      dismissDuplicateNoticeForFeedback();
      const message = extractApiError(err, "Submission failed");
      if (/required fields missing/i.test(message)) {
        const fieldList = message.split(/required fields missing:\s*/i)[1];
        setMissingFields(fieldList ? fieldList.split(/,\s*/) : [message]);
        toast.error("Required fields are missing.");
        return;
      }
      toast.error(message);
    },
  });

  const submitPreparedLpoMutation = useMutation({
    mutationFn: () => workflowAPI.submitLpo(activeTask!.id),
    onSuccess: async () => {
      toast.success("LPO submitted for approvals");
      setWorkflowActionCompleted(false);
      await Promise.all([
        qc.invalidateQueries({ queryKey: ["form", id] }),
        qc.invalidateQueries({ queryKey: ["form-workflow", id] }),
        qc.invalidateQueries({ queryKey: ["workflow", "my-tasks"] }),
      ]);
    },
    onError: (err) => toast.error(extractApiError(err, "Could not submit the prepared LPO for approvals.")),
  });

  const commentMutation = useMutation({
    mutationFn: (content: string) => documentsAPI.addComment(id!, content),
    onSuccess: () => { setComment(""); qc.invalidateQueries({ queryKey: ["form", id] }); },
    onError: (err) => toast.error(extractApiError(err, "Failed to add comment")),
  });

  const updateFormMutation = useMutation({
    mutationFn: (_options?: { suppressSuccessToast?: boolean }) => formAutosave.finalizeNow(),
    onSuccess: (_data, options) => {
      if (!options?.suppressSuccessToast) toast.success("Form updated.");
      setFormEditing(false);
      formDirtyRef.current = false;
      setFormIsDirty(false);
      qc.invalidateQueries({ queryKey: ["form", id] });
      qc.invalidateQueries({ queryKey: ["forms"] });
    },
    onError: (err: any) => toast.error(extractApiError(err, "Could not update the form.")),
  });

  const saveFormAsDraftMutation = useMutation({
    mutationFn: () => formAutosave.finalizeNow(),
    onSuccess: () => {
      toast.success("Saved as draft.");
      formDirtyRef.current = false;
      setFormIsDirty(false);
      qc.invalidateQueries({ queryKey: ["form", id] });
    },
    onError: (err: any) => toast.error(extractApiError(err, "Failed to save draft")),
  });

  const deleteDraftMutation = useMutation({
    mutationFn: async () => {
      if (!doc?.id) return;
      if (formEditing) {
        await formAutosave.discardDraft();
      } else {
        await documentsAPI.delete(doc.id);
      }
    },
    onSuccess: () => {
      toast.success("Draft deleted and moved to Trash.");
      if (doc?.id) {
        qc.setQueryData(["requisitions", "pool"], (current: any) => current
          ? { ...current, results: (current.results ?? []).filter((d: any) => String(d.id) !== String(doc.id)) }
          : current);
      }
      void qc.invalidateQueries({ queryKey: ["documents"] });
      void qc.invalidateQueries({ queryKey: ["requisitions"] });
      void qc.invalidateQueries({ queryKey: ["requisitions", "pool"] });
      void qc.invalidateQueries({ queryKey: ["trash"] });
      navigate("/list");
    },
    onError: () => toast.error("Could not delete this draft."),
  });

  const retirementSubmissionAvailable = Boolean(
    doc?.can_submit_retirement
    && doc?.metadata?.form?.travel_retirement?.enabled
    && formData?.sections,
  );
  useEffect(() => {
    if (!retirementSubmissionAvailable) return;
    const frame = window.requestAnimationFrame(() => {
      retirementFormRef.current?.scrollIntoView({ behavior: "smooth", block: "end" });
    });
    return () => window.cancelAnimationFrame(frame);
  }, [doc?.id, retirementSubmissionAvailable]);

  if (isLoading) {
    return (
      <div className="flex h-full items-center justify-center bg-white">
        <Loader2 className="h-8 w-8 animate-spin text-[#287EAD]" />
      </div>
    );
  }

  if (!doc) {
    return (
      <div className="mx-auto mt-10 max-w-xl border border-[#C8CDD2] bg-white p-8 shadow-sm">
        <div className="flex items-start gap-3">
          <AlertTriangle className="mt-1 h-6 w-6 text-amber-500" />
          <div>
            <h2 className="text-xl font-semibold text-[#1F2933]">Form not found</h2>
            <p className="mt-2 text-sm text-[#5E6870]">This form is no longer available.</p>
          </div>
        </div>
        <Link to="/list" className="mt-6 inline-flex items-center gap-2 bg-[#287EAD] px-4 py-2 text-sm font-semibold text-white hover:bg-[#246d9c]">
          <ArrowLeft className="h-4 w-4" /> Back to Requisitions
        </Link>
      </div>
    );
  }

  if (!formData?.sections) {
    return <NonFormDocumentViewer doc={doc} />;
  }

  const isOwnerOrSubmitter = doc.uploaded_by?.id === user?.id || doc.owned_by?.id === user?.id;
  const hasAdminAccess = Boolean(user?.has_admin_access);
  const handoffEditorId = doc.metadata?.form?.return_for_rework?.editor_id;
  const hasPreviousApproverHandoff = doc.status === "returned" && Boolean(handoffEditorId);
  const isReturnedReworkEditor = hasPreviousApproverHandoff
    && String(handoffEditorId ?? "") === String(user?.id ?? "");
  const isUnassignedHandoffViewer = hasPreviousApproverHandoff && !isReturnedReworkEditor;
  const canSubmitPreparedLpo = Boolean(
    formData?.lpo_generation_ready
    && preparedLpo
    && activeTask?.status === "awaiting_posting"
    && (activeTask?.step as any)?.prepare_lpo_after_approval
    && !isUnassignedHandoffViewer
    && !isReturnedReworkEditor,
  );
  const canEdit = !isUnassignedHandoffViewer
    && (hasAdminAccess || (doc.permissions ?? []).includes("edit"));
  const canDownload = hasAdminAccess || (doc.permissions ?? []).includes("download");
  const canDownloadLpo = hasAdminAccess || (lpoDocumentQuery.data?.permissions ?? []).includes("download");
  const canDownloadPaymentVoucher = hasAdminAccess
    || (paymentVoucherDocumentQuery.data?.permissions ?? []).includes("download");
  const canDownloadImprestPaymentVoucher = hasAdminAccess
    || (imprestPaymentVoucherDocumentQuery.data?.permissions ?? []).includes("download");
  const canComment = hasAdminAccess || (doc.permissions ?? []).includes("comment");
  const canApprove = !isUnassignedHandoffViewer
    && (hasAdminAccess || (doc.permissions ?? []).includes("approve"));
  const hasActiveApprovalTask = Boolean(activeTask && activeTask.status === "in_progress");
  const isRetirementSubmitter = Boolean(doc.can_submit_retirement);

  function formProcessStep() {
    if (isReturnedReworkEditor) {
      return doc.metadata?.form?.return_for_rework?.editor_process_step
        || doc.builder_process_step
        || doc.status;
    }
    const returnedToSubmitter = doc.status === "returned"
      && !hasPreviousApproverHandoff
      && doc.uploaded_by?.id === user?.id;
    if (returnedToSubmitter) return "draft";
    if (isRetirementSubmitter && doc.builder_process_step === "lpo_approved") return "retirement_ready";
    return doc.builder_process_step || doc.status;
  }
  function canEditConditionalSections() {
    return !isUnassignedHandoffViewer && (
      hasAdminAccess || isOwnerOrSubmitter || hasActiveApprovalTask || isReturnedReworkEditor
    );
  }

  const step = formProcessStep();
  const completedStages = doc.metadata?.form?.completed_workflow_stages;
  const requisitionApproved = Array.isArray(completedStages) && completedStages.includes("requisition");
  const lpoApproved = Array.isArray(completedStages) && completedStages.includes("lpo");
  const canEditRetirementSection = canEdit
    && requisitionApproved
    && lpoApproved
    && ["lpo_approved", "retirement_ready"].includes(step)
    && hasVisibleRetirementEditSection(formData.sections ?? [], formData.values ?? {}, step, {
      groupNames: user?.group_names ?? [],
      isAdmin: Boolean(user?.has_admin_access || user?.is_staff),
      isRetirementSubmitter,
    });
  const retirementOnlyEdit = canEditRetirementSection && isApprovalLockedStatus(step) && !hasActiveApprovalTask;
  const retirementSectionReadOnly = !lpoApproved;
  const retirementAwaitingSubmission = Boolean(
    formData?.travel_retirement?.enabled
    && requisitionApproved
    && lpoApproved
    && ["lpo_approved", "retirement_ready"].includes(step),
  );
  const canEditForm = ["draft", "returned"].includes(doc.status) && canEdit;
  const canManageDraft = String(doc?.status || "").toLowerCase() === "draft"
    && (user?.has_admin_access || String(doc?.uploaded_by?.id) === String(user?.id));
  const budgetEnabled = Boolean(doc.metadata?.sunsystems?.budget?.enabled);
  const journalEnabled = Boolean(doc.metadata?.sunsystems?.journal?.enabled);
  const purchaseOrderEnabled = Boolean(doc.metadata?.sunsystems?.purchase_order?.enabled)
    || String(doc.metadata?.sunsystems?.journal?.component ?? "").toLowerCase() === "purchaseorder";
  const sunSystemsPostingEnabled = journalEnabled || purchaseOrderEnabled;
  const journalStages = doc.metadata?.sunsystems?.journal?.stages as Array<{ stage: number; enabled?: boolean }> | undefined;
  const availableStages = journalStages?.filter((s) => s.enabled !== false).map((s) => s.stage).sort((a, b) => a - b) || [1];

  const isRetirementPhase = doc.builder_workflow_phase === "retirement";
  const isRetirementSubmitted = isRetirementPhase && step === "retirement_pending";
  const isLpoWorkflowStep = ["lpo_pending", "lpo_approved", "retirement_ready", "retirement_pending", "retirement_approved", "fully_approved"].includes(step);
  const canPreviewSunSystemsPayload = journalEnabled || (purchaseOrderEnabled && isLpoWorkflowStep);
  const payloadInitialStage = isRetirementSubmitted ? 2 : (purchaseOrderEnabled && isLpoWorkflowStep ? 1000 : 1);
  const isRetirementFinalized = isRetirementPhase && isFinalFormProcessStep(step);
  const canSubmitRequest = ["draft", "returned"].includes(doc.status)
    && !isUnassignedHandoffViewer
    && (!isRetirementPhase || doc.status === "returned")
    && (canApprove || isOwnerOrSubmitter || (doc.permissions ?? []).includes("submit"));
  // Only allow retirement submission if template has multiple stages configured (Stage 2 exists)
  const hasRetirementStage = availableStages.includes(2)
    || Boolean(doc.metadata?.form?.travel_retirement?.enabled);
  const canSubmitRetirement = !isUnassignedHandoffViewer && !isReturnedReworkEditor && Boolean(doc.can_submit_retirement) && !isRetirementFinalized && hasRetirementStage
    && (canApprove || isOwnerOrSubmitter || (doc.permissions ?? []).includes("submit"));
  // Retirement is submitted by the person who raised the requisition. Approval
  // permissions and document-level submit access must not expose this action to approvers.
  const isRequisitioner = String(doc.uploaded_by?.id ?? "") === String(user?.id ?? "");
  const canInitiateRetirement = isRequisitioner;
  const showRetirementSubmit = !isUnassignedHandoffViewer && !isReturnedReworkEditor && Boolean(doc.metadata?.form?.travel_retirement?.enabled)
    && requisitionApproved
    && canInitiateRetirement
    && canSubmitRetirement
    && hasVisibleRetirementEditSection(formData.sections ?? [], formData.values ?? {}, step, {
      groupNames: user?.group_names ?? [],
      isAdmin: Boolean(user?.has_admin_access || user?.is_staff),
      isRetirementSubmitter,
    });
  const retirementReview = buildRetirementReview(
    formData.sections ?? [],
    formEditing ? formValues : (formData.values ?? {}),
    step,
  );
  // Server-computed, travel-aware: requisition -> (rfq | lpo for Travel) -> lpo.
  const procurementNextStage = doc.builder_next_stage ?? null;
  const canSubmitProcurementStage = !isUnassignedHandoffViewer && !isReturnedReworkEditor && Boolean(procurementNextStage) && (canApprove || isOwnerOrSubmitter);
  const canSubmit = canSubmitRequest || canSubmitProcurementStage;
  const canResubmitAtBottom = doc.status === "returned" && canSubmitRequest;
  const submitLabel = canSubmitProcurementStage
    ? `Submit ${procurementNextStage!.toUpperCase()}`
    : doc.status === "returned"
      ? "Resubmit"
      : "Submit for approval";
  const hideWorkflowDiagnosticsInline = ["lpo", "retirement"].includes(workflowPhase);
  const hasWorkflowDiagnostics = isWorkflowActiveOrCompleted(step) || sunSystemsPostingEnabled;
  const hasStickyApprovalFooter = Boolean(
    activeTask && activeTask.status !== "awaiting_posting" && !isReturnedReworkEditor,
  );

  const startFormEdit = () => {
    if (!(["draft", "returned"].includes(doc.status) && canEdit)) return;
    setFormValues({ ...(formData.values ?? {}) });
    formDirtyRef.current = false;
    setFormIsDirty(false);
    setFormEditing(true);
  };
  const retryLpoPreview = async () => {
    await lpoPdfQuery.refetch();
  };
  const handlePrintRequisition = async () => {
    if (!canDownload) return;
    try {
      await documentsAPI.filePrintEvent(doc.id);
      const source = document.getElementById("requisition-printable");
      if (!source) throw new Error("Printable requisition is not available.");

      document.getElementById("requisition-print-root")?.remove();
      const printRoot = document.createElement("main");
      printRoot.id = "requisition-print-root";
      printRoot.setAttribute("aria-label", "Requisition print preview");
      const formCopy = source.cloneNode(true) as HTMLElement;
      formCopy.removeAttribute("id");
      formCopy.classList.remove("hidden");
      formCopy.classList.remove("requisition-print-source");
      const originalInputs = source.querySelectorAll<HTMLInputElement>("input");
      const copiedInputs = formCopy.querySelectorAll<HTMLInputElement>("input");
      originalInputs.forEach((input, index) => {
        const copy = copiedInputs[index];
        if (!copy) return;
        copy.value = input.value;
        copy.checked = input.checked;
      });
      const originalTextareas = source.querySelectorAll<HTMLTextAreaElement>("textarea");
      const copiedTextareas = formCopy.querySelectorAll<HTMLTextAreaElement>("textarea");
      originalTextareas.forEach((field, index) => {
        if (copiedTextareas[index]) copiedTextareas[index].value = field.value;
      });
      const originalSelects = source.querySelectorAll<HTMLSelectElement>("select");
      const copiedSelects = formCopy.querySelectorAll<HTMLSelectElement>("select");
      originalSelects.forEach((field, index) => {
        const copy = copiedSelects[index];
        if (!copy) return;
        Array.from(copy.options).forEach((option, optionIndex) => {
          option.selected = field.options[optionIndex]?.selected ?? false;
        });
      });
      formCopy.querySelectorAll<HTMLInputElement>("input").forEach((input) => {
        if (input.dataset.templateDatePicker === "true") {
          input.remove();
          return;
        }
        const type = input.type.toLowerCase();
        if (type === "hidden" || type === "file") {
          input.remove();
          return;
        }
        if (type === "radio" && !input.checked) {
          input.remove();
          return;
        }
        const value = input.dataset.templateDateInput === "true"
          ? input.value.trim()
          : type === "checkbox"
          ? (input.checked ? "Yes" : "No")
          : type === "radio"
            ? "✓"
            : type === "date" && input.value
              ? (() => {
                const [year, month, day] = input.value.split("-");
                return `${day}/${month}/${year}`;
              })()
              : input.value.trim();
        const text = document.createElement("span");
        text.className = "requisition-print-value";
        text.textContent = value || "—";
        input.replaceWith(text);
      });
      formCopy.querySelectorAll<HTMLTextAreaElement>("textarea").forEach((field) => {
        const text = document.createElement("span");
        text.className = "requisition-print-value";
        text.textContent = field.value.trim() || "—";
        field.replaceWith(text);
      });
      formCopy.querySelectorAll<HTMLSelectElement>("select").forEach((field) => {
        const text = document.createElement("span");
        text.className = "requisition-print-value";
        const selected = Array.from(field.selectedOptions).map((option) => option.label).filter(Boolean).join(", ");
        text.textContent = !selected || /^select\b/i.test(selected) ? "—" : selected;
        field.replaceWith(text);
      });
      formCopy.querySelectorAll<HTMLButtonElement>('button[aria-haspopup="listbox"], button[data-external-select-trigger]').forEach((button) => {
        const label = button.textContent?.trim() ?? "";
        const text = document.createElement("span");
        text.className = "requisition-print-value";
        text.textContent = /^select\b/i.test(label) ? "—" : label || "—";
        button.replaceWith(text);
      });
      formCopy.querySelectorAll("button").forEach((button) => button.remove());
      printRoot.appendChild(formCopy);
      document.body.appendChild(printRoot);

      document.body.classList.add("requisition-print-enabled");
      const cleanup = () => {
        document.body.classList.remove("requisition-print-enabled");
        printRoot.remove();
      };
      window.addEventListener("afterprint", cleanup, { once: true });
      window.print();
      window.setTimeout(cleanup, 60_000);
    } catch {
      toast.error("Download permission is required to print this requisition.");
    }
  };
  const handleDownloadLpo = async () => {
    if (!generatedLpoId || !canDownloadLpo) return;
    try {
      const response = await documentsAPI.downloadAsPdf(generatedLpoId);
      const blobUrl = URL.createObjectURL(new Blob([response.data], { type: "application/pdf" }));
      const link = document.createElement("a");
      link.href = blobUrl;
      link.download = `Purchase_Order_${generatedLpoReference || "LPO"}.pdf`;
      document.body.appendChild(link);
      link.click();
      link.remove();
      window.setTimeout(() => URL.revokeObjectURL(blobUrl), 1_000);
    } catch {
      toast.error("Could not download the LPO. Check your Download permission and retry.");
    }
  };
  const handleDownloadPaymentVoucher = async () => {
    if (!paymentVoucherId || !canDownloadPaymentVoucher) return;
    try {
      const response = await documentsAPI.downloadAsPdf(paymentVoucherId);
      const blobUrl = URL.createObjectURL(new Blob([response.data], { type: "application/pdf" }));
      const link = document.createElement("a");
      link.href = blobUrl;
      link.download = `Payment_Voucher_${paymentVoucherReference || "PV"}.pdf`;
      document.body.appendChild(link);
      link.click();
      link.remove();
      window.setTimeout(() => URL.revokeObjectURL(blobUrl), 1_000);
    } catch {
      toast.error("Could not download the payment voucher. Check your Download permission and retry.");
    }
  };
  const handleDownloadImprestPaymentVoucher = async () => {
    if (!imprestPaymentVoucherId || !canDownloadImprestPaymentVoucher) return;
    try {
      const response = await documentsAPI.downloadAsPdf(imprestPaymentVoucherId);
      const blobUrl = URL.createObjectURL(new Blob([response.data], { type: "application/pdf" }));
      const link = document.createElement("a");
      link.href = blobUrl;
      link.download = `Imprest_Payment_Voucher_${imprestPaymentVoucherReference || "PV"}.pdf`;
      document.body.appendChild(link);
      link.click();
      link.remove();
      window.setTimeout(() => URL.revokeObjectURL(blobUrl), 1_000);
    } catch {
      toast.error("Could not download the Imprest Payment Voucher. Check your Download permission and retry.");
    }
  };
  const saveForm = () => {
    const missing = requiredFieldLabels(formData.sections ?? [], formValues, {
      groupNames: user?.group_names ?? [],
      isAdmin: Boolean(user?.has_admin_access || user?.is_staff),
      isRetirementSubmitter,
      canEditConditionalSections: canEditConditionalSections(),
    }, step);
    const pastDates = pastDateFieldLabels(formData.sections ?? [], formValues, {
      groupNames: user?.group_names ?? [],
      isAdmin: Boolean(user?.has_admin_access || user?.is_staff),
      isRetirementSubmitter,
      canEditConditionalSections: canEditConditionalSections(),
    }, step);
    if (missing.length || pastDates.length) {
      setMissingFields([...missing, ...pastDates.map((field) => `Past date: ${field}`)]);
      toast.error(`${missing.length} required field${missing.length === 1 ? "" : "s"} still need${missing.length === 1 ? "s" : ""} attention.`);
      return;
    }
    setMissingFields([]);
    updateFormMutation.mutate({});
  };
  const savePendingFormEditsBeforeApproval = async () => {
    const valuesToCheck = formEditing ? formValues : (formData?.values ?? {});
    const viewer = {
      groupNames: user?.group_names ?? [],
      isAdmin: Boolean(user?.has_admin_access || user?.is_staff),
      isRetirementSubmitter,
      canEditConditionalSections: canEditConditionalSections(),
    };
    const missing = requiredFieldLabels(formData?.sections ?? [], valuesToCheck, viewer, step);
    const pastDates = pastDateFieldLabels(formData?.sections ?? [], valuesToCheck, viewer, step);
    if (missing.length || pastDates.length) {
      setMissingFields([...missing, ...pastDates.map((field) => `Past date: ${field}`)]);
      if (!formEditing) {
        setFormValues({ ...(formData?.values ?? {}) });
        formDirtyRef.current = false;
        setFormIsDirty(false);
        setFormEditing(true);
      }
      toast.error(
        `${missing.length + pastDates.length} required field${missing.length + pastDates.length === 1 ? "" : "s"} need${missing.length + pastDates.length === 1 ? "s" : ""} attention.`,
      );
      throw new Error("FORM_REQUIRED_FIELDS");
    }
    setMissingFields([]);
    if (formEditing && formDirtyRef.current) {
      await updateFormMutation.mutateAsync({ suppressSuccessToast: true });
    }
  };
  const dismissWorkflowCompletion = () => {
    // Start refreshing the listing cache, then navigate immediately. Waiting
    // for the full requisitions pool request here made the OK button feel slow.
    void refreshRequisitionListings().catch(() => {
      void qc.invalidateQueries({ queryKey: ["requisitions", "pool"] });
    });
    navigate("/list", { replace: true });
  };

  // Leaving edit mode throws away unsaved work — always confirm first.
  const cancelFormEdit = async () => {
    if (formDirtyRef.current) {
      try {
        await formAutosave.saveNow(true);
      } catch {
        toast.error("Could not save your latest changes. Please try again before leaving edit mode.");
        return;
      }
    }
    setFormEditing(false);
    formDirtyRef.current = false;
    setFormIsDirty(false);
    setMissingFields([]);
  };

  const auditCount = auditLogs?.count ?? 0;
  const auditPages = Math.max(1, Math.ceil(auditCount / AUDIT_PAGE_SIZE));

  const tabs: { id: TabId; label: string }[] = [
    { id: "details", label: "Details" },
    { id: "history", label: `History (${(doc.versions ?? []).length})` },
    { id: "comments", label: `Comments (${doc.comments?.length ?? 0})` },
    { id: "audit", label: "Audit trail" },
  ];

  return (
    <div className="form-detail-page flex min-h-0 flex-1 flex-col bg-[#F2F6F9] text-[#1F2933]">
      <style>{`@page { size: A4 portrait; margin: 8mm; }
      @media print {
        body * { visibility: hidden !important; }
        body:not(.requisition-print-enabled) * { display: none !important; }
        body.requisition-print-enabled > #root { display: none !important; }
        body.requisition-print-enabled #requisition-print-root,
        body.requisition-print-enabled #requisition-print-root * { visibility: visible !important; }
        body.requisition-print-enabled #requisition-print-root { display: block !important; position: static !important; width: 100% !important; padding: 0 !important; color: #1f2933 !important; background: white !important; font-family: Arial, sans-serif !important; }
        #requisition-print-root * { color: #1f2933 !important; }
        #requisition-print-root .rq-print-document { display: block !important; width: 100% !important; color: #1f2933 !important; font: 8pt Arial, sans-serif !important; }
        #requisition-print-root .rq-print-org { display: flex !important; flex-direction: column; align-items: center; gap: 1.5mm; padding: 1mm 0 1mm; margin-bottom: 0; border: 0; text-align: center; font-size: 10pt; font-weight: 700; line-height: 1.5; }
        #requisition-print-root .rq-print-logo { display: block !important; width: 38mm !important; height: auto !important; max-height: 25mm; object-fit: contain; }
        #requisition-print-root .rq-print-title { position: relative; display: flex !important; justify-content: center; align-items: baseline; border-bottom: 1.5pt solid #287ead; padding: 1mm 0 2.5mm; margin-bottom: 3mm; text-align: center; }
        #requisition-print-root .rq-print-title h2 { margin: 0; padding: 0; border: 0; background: transparent !important; font-size: 9pt; font-weight: 600; text-transform: uppercase; }
        #requisition-print-root .rq-print-title span { position: absolute; right: 0; font-weight: 700; }
        #requisition-print-root .rq-print-document section { display: block !important; margin: 2.5mm 0; }
        #requisition-print-root .rq-print-document section h2 { margin: 0 0 1.5mm; padding: 1mm 1.5mm; border-bottom: 1pt solid #9aa6af; background: #eef3f7 !important; font-size: 8pt; text-transform: uppercase; }
        #requisition-print-root .rq-print-details { display: grid !important; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 1mm 3mm; margin: 1.5mm 0; }
        #requisition-print-root .rq-print-details-two { grid-template-columns: repeat(2, minmax(0, 1fr)) !important; }
        #requisition-print-root .rq-print-details > div { display: flex !important; gap: 1mm; min-width: 0; }
        #requisition-print-root .rq-print-details b { min-width: 27mm; }
        #requisition-print-root .rq-print-details span { overflow-wrap: anywhere; }
        #requisition-print-root .rq-print-answer { display: grid !important; grid-template-columns: 40mm 1fr 20mm 2fr; gap: 2mm; }
        #requisition-print-root .rq-print-table { margin: 1.5mm 0; }
        #requisition-print-root .rq-print-subheading { margin: 2mm 0 1mm; color: #405767 !important; font-size: 7.5pt; font-weight: 700; text-transform: uppercase; }
        #requisition-print-root .rq-print-signatures { display: grid !important; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 2mm; margin-top: 2mm; }
        #requisition-print-root .rq-print-signature-pair { display: grid !important; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 2mm; margin-top: 2mm; }
        #requisition-print-root .rq-print-signature-pair .rq-print-signatures { display: block !important; margin-top: 0 !important; }
        #requisition-print-root .rq-print-signature { display: block !important; min-height: 16mm; padding: 1.5mm; border: 0.5pt solid #aeb5bb; }
        #requisition-print-root .rq-print-signature img { display: block !important; width: auto !important; max-width: 52mm; max-height: 19mm; object-fit: contain; }
        #requisition-print-root .rq-print-signature-has-image { min-height: 22mm !important; }
        #requisition-print-root .rq-print-signature-line { display: block !important; width: 40mm; height: 8mm; border-bottom: 0.5pt solid #333; }
        #requisition-print-root .rq-print-footnote { display: block !important; margin-top: 3mm; padding-top: 1mm; border-top: 0.5pt solid #9aa6af; font-size: 7pt; }
        #requisition-print-root .overflow-hidden, #requisition-print-root .overflow-x-auto, #requisition-print-root .overflow-auto { overflow: visible !important; }
        #requisition-print-root .min-w-full { min-width: 0 !important; width: 100% !important; }
        #requisition-print-root table { width: 100% !important; table-layout: fixed !important; border-collapse: collapse !important; }
        #requisition-print-root th, #requisition-print-root td { width: auto !important; min-width: 0 !important; padding: 5pt 4pt !important; border: 1px solid #aeb5bb !important; white-space: normal !important; overflow-wrap: anywhere !important; font-size: 8pt !important; }
        #requisition-print-root th { background: #eef3f7 !important; color: #263746 !important; }
        #requisition-print-root tr { break-inside: avoid; }
        #requisition-print-root thead { display: table-header-group; }
        #requisition-print-root h3, #requisition-print-root h4 { break-after: avoid; }
        #requisition-print-root input, #requisition-print-root textarea, #requisition-print-root select { display: none !important; }
        #requisition-print-root button, #requisition-print-root [role="button"] { display: none !important; }
        #requisition-print-root .requisition-print-value { display: block !important; min-height: 1em; color: #1f2933 !important; font-size: 9pt !important; font-weight: 400 !important; opacity: 1 !important; }
        #requisition-print-root .grid { gap: 4mm !important; }
        #requisition-print-root .shadow-sm { box-shadow: none !important; }
      }`}</style>
      <WorkspaceCommandBar>
        <button
          onClick={() => navigate("/list")}
          className="flex h-8 items-center gap-1 border border-white/20 bg-white/10 px-3 text-xs text-white/85 hover:text-white"
        >
          <ArrowLeft className="h-3.5 w-3.5" /> Requisitions
        </button>
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2">
            <h1 className="truncate text-base font-semibold">{doc.title}</h1>
            <span className={cn(
              "inline-flex items-center border px-2.5 py-0.5 text-xs font-bold shadow-sm",
              getCommandStatusClass(doc.status),
            )}>
              {getCommandStatusLabel(doc.status)}
            </span>
            {isRetirementPhase && (() => {
              const variance = (doc.metadata as any)?.form?.retirement_variance as RetirementVariance | undefined;
              if (!variance) return null;
              const amount = Number(variance.amount ?? 0);
              if (!variance.kind || !Number.isFinite(amount) || amount === 0) return null;
              const isOver = variance.kind === "over";
              return (
                <span className={cn(
                  "inline-flex items-center gap-1.5 border px-2.5 py-0.5 text-xs font-semibold shadow-sm",
                  isOver ? "border-red-200 bg-red-50 text-red-800" : "border-amber-200 bg-amber-50 text-amber-900",
                )}>
                  {isOver ? <TrendingUp className="h-3 w-3" /> : <TrendingDown className="h-3 w-3" />}
                  {isOver ? "Overspent" : "Underspent"} {formatMoney(amount, doc.currency)}
                </span>
              );
            })()}
            {formData?.booked_early?.reason === "unreconciled_retirement" && (
              <span
                className="inline-flex items-center gap-1.5 border border-amber-300 bg-amber-100 px-2.5 py-0.5 text-xs font-bold text-amber-900 shadow-sm"
                title={`Raised while reconciliation for ${formData.booked_early.blocking_reference || "an earlier requisition"} was outstanding.`}
              >
                <Info className="h-3 w-3" aria-hidden="true" /> Booked early
              </span>
            )}
          </div>
          <p className="mt-0.5 truncate text-[11px] text-white/75">
            {doc.reference_number} · {doc.document_type?.name || "Form"}
          </p>
        </div>
      </WorkspaceCommandBar>

      <div className={cn(
        "scrollbar-minimal relative mx-auto grid min-h-0 w-full max-w-[2000px] flex-1 grid-cols-1 items-start gap-5 overflow-y-auto px-4 py-5 sm:px-6 lg:grid-cols-12 lg:gap-6",
        detailsOpen ? "pr-8" : "pr-12",
      )}>

        {/* Details-panel toggle — pinned to the right edge */}
        <button
          type="button"
          onClick={() => setDetailsOpen((o) => !o)}
          title={detailsOpen ? "Hide details panel" : "Show details panel"}
          className="absolute right-2 top-2 z-20 flex h-9 w-9 items-center justify-center rounded border border-[#D7E2E9] bg-white text-[#5E6870] shadow-sm hover:bg-[#EEF6FB] hover:text-[#287EAD] transition-colors"
        >
          {detailsOpen
            ? <PanelRightClose className="h-4 w-4" />
            : <PanelRightOpen className="h-4 w-4" />}
        </button>

        {/* Form column */}
        <div className={cn(
          "space-y-4",
          detailsOpen ? "lg:col-span-8" : "lg:col-span-12",
        )}>
          <div className="overflow-hidden border border-[#D7E2E9] bg-white shadow-[0_4px_18px_rgba(31,55,72,0.05)]">
            <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[#E2EAF0] bg-gradient-to-r from-white to-[#F7FAFC] px-4 py-3 sm:px-5">
              <div className="flex min-w-0 flex-wrap items-center gap-2">
                <p className="text-sm font-bold text-[#1F2933]">Form</p>
                {doc.reference_number && (
                  <span className="inline-flex items-center border border-[#B7D7E8] bg-[#EEF6FB] px-2 py-0.5 text-[11px] font-semibold text-[#1E648A]">
                    {doc.reference_number}
                  </span>
                )}
                {(showImprestGateBanner || showLpoGateBanner) ? (
                  <PostingGateHeaderReminder
                    kind={showImprestGateBanner ? "imprest" : "lpo"}
                    retrying={gateRetrying}
                    onRetry={() => void retryGatePostings(
                      showImprestGateBanner ? failedImprestGatePostings : failedCombinedLpoGatePostings,
                    )}
                  />
                ) : (
                  <span className="text-xs text-[#5E6870]">
                    {formEditing ? (formAutosave.status === "saving" || formAutosave.status === "unsaved" ? "Saving changes…" : formAutosave.status === "error" ? "Autosave failed" : formAutosave.status === "saved" ? "Changes saved" : "Editing") : formData?.lpo_posting_complete ? "LPO posted to SunSystems" : canSubmitProcurementStage ? `${procurementNextStage!.toUpperCase()} stage is ready to start` : canSubmitRetirement ? "Retirement stage — fill expenditure, then submit" : canEditForm && isOwnerOrSubmitter ? "Click Edit form to modify" : canEdit && !isOwnerOrSubmitter ? "Your permitted changes save automatically" : "Filled in-app"}
                  </span>
                )}
                {formData?.imprest_payment_voucher_status === "pending" && !imprestPaymentVoucherId && (
                  <span role="status" className="inline-flex items-center gap-1.5 text-xs font-medium text-[#287EAD]">
                    <Loader2 className="h-3.5 w-3.5 animate-spin" /> Generating DSA Payment Voucher…
                  </span>
                )}
              </div>
              <div className="flex items-center gap-2 flex-wrap justify-end">
                {canSubmit && !canResubmitAtBottom && (
                  <button
                    type="button"
                    onClick={() => submitMutation.mutate({ workflowStage: procurementNextStage ?? undefined })}
                    disabled={submitMutation.isPending}
                    className="inline-flex items-center gap-1.5 bg-[#287EAD] px-3 py-1.5 text-xs font-semibold text-white hover:bg-[#1E6F99] disabled:opacity-50"
                  >
                    {submitMutation.isPending && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                    <Send className="h-3.5 w-3.5" /> {submitLabel}
                  </button>
                )}
                {!isReturnedReworkEditor && canPreviewSunSystemsPayload && (
                  <button type="button" onClick={() => setShowJournalXml((s) => !s)}
                    className={cn(
                      "inline-flex items-center gap-1.5 border border-[#AEB5BB] bg-white px-2.5 py-1.5 text-xs font-semibold text-[#1F2933] hover:bg-[#F3F5F6]",
                      showJournalXml && "bg-[#EEF6FB] text-[#287EAD] border-[#287EAD]/50",
                    )}>
                    <FileCode className="h-3.5 w-3.5" /> {isRetirementSubmitted ? "Retirement XML" : purchaseOrderEnabled && isLpoWorkflowStep ? "LPO XML" : "Journal XML"}
                  </button>
                )}
                {!isReturnedReworkEditor && canDownload && (
                  <button type="button" onClick={() => void handlePrintRequisition()}
                    className="inline-flex items-center gap-1.5 border border-[#AEB5BB] bg-white px-2.5 py-1.5 text-xs font-semibold text-[#1F2933] hover:bg-[#F3F5F6]">
                    <Printer className="h-3.5 w-3.5" /> Print requisition
                  </button>
                )}
                {!isReturnedReworkEditor && generatedLpos.length > 1 && (
                  <CustomListbox
                    value={generatedLpoId ?? ""}
                    onChange={(val) => setSelectedLpoId(val)}
                    options={generatedLpos.map((lpo, index) => ({
                      value: lpo.id,
                      label: `${lpo.table_label || `LPO ${index + 1}`} · ${lpo.reference || "Pending SunSystems number"}`,
                    }))}
                    buttonClassName="max-w-44 border border-[#C8CDD1] bg-white px-2 py-1.5 text-xs text-[#1F2933] text-left hover:border-[#287EAD] transition-colors"
                    ariaLabel="Select LPO"
                  />
                )}
                {!isReturnedReworkEditor && generatedLpoId && canDownloadLpo && (
                  <button type="button" onClick={() => void handleDownloadLpo()} className="inline-flex items-center gap-1.5 border border-[#287EAD] bg-[#287EAD] px-2.5 py-1.5 text-xs font-semibold text-white hover:bg-[#1E6F99]">
                    <Download className="h-3.5 w-3.5" /> Download LPO
                  </button>
                )}
                {!isReturnedReworkEditor && generatedLpoId && (
                  <button type="button" onClick={() => { setLpoMinimized(false); setLpoModalOpen(true); }} className="inline-flex items-center gap-1.5 border border-[#AEB5BB] bg-white px-2.5 py-1.5 text-xs font-semibold text-[#1F2933] hover:bg-[#F3F5F6]">
                    <Eye className="h-3.5 w-3.5" /> Open LPO
                  </button>
                )}
                {!isReturnedReworkEditor && paymentVoucherId && canDownloadPaymentVoucher && (
                  <button type="button" onClick={() => void handleDownloadPaymentVoucher()} className="inline-flex items-center gap-1.5 border border-[#287EAD] bg-[#287EAD] px-2.5 py-1.5 text-xs font-semibold text-white hover:bg-[#1E6F99]">
                    <Download className="h-3.5 w-3.5" /> Download PV
                  </button>
                )}
                {!isReturnedReworkEditor && paymentVoucherId && (
                  <button type="button" onClick={() => setPaymentVoucherModalOpen(true)} className="inline-flex items-center gap-1.5 border border-[#AEB5BB] bg-white px-2.5 py-1.5 text-xs font-semibold text-[#1F2933] hover:bg-[#F3F5F6]">
                    <Eye className="h-3.5 w-3.5" /> Open PV
                  </button>
                )}
                {!isReturnedReworkEditor && imprestPaymentVoucherId && canDownloadImprestPaymentVoucher && (
                  <button type="button" onClick={() => void handleDownloadImprestPaymentVoucher()} className="inline-flex items-center gap-1.5 border border-[#287EAD] bg-[#287EAD] px-2.5 py-1.5 text-xs font-semibold text-white hover:bg-[#1E6F99]">
                    <Download className="h-3.5 w-3.5" /> Download DSA PV
                  </button>
                )}
                {!isReturnedReworkEditor && imprestPaymentVoucherId && (
                  <button type="button" onClick={() => setImprestPaymentVoucherModalOpen(true)} className="inline-flex items-center gap-1.5 border border-[#AEB5BB] bg-white px-2.5 py-1.5 text-xs font-semibold text-[#1F2933] hover:bg-[#F3F5F6]">
                    <Eye className="h-3.5 w-3.5" /> Open DSA PV
                  </button>
                )}
                {!formEditing && canEditForm && isOwnerOrSubmitter && !reworkResubmitted && (
                  <button type="button" onClick={startFormEdit}
                    className="inline-flex items-center gap-1.5 border border-[#287EAD] px-2.5 py-1.5 text-xs font-semibold text-[#287EAD] hover:bg-[#EEF6FB]">
                    <Edit2 className="h-3.5 w-3.5" /> Edit form
                  </button>
                )}
                {formEditing && isOwnerOrSubmitter && !isReturnedReworkEditor && (
                  <>
                    <button type="button" onClick={cancelFormEdit}
                      disabled={updateFormMutation.isPending || saveFormAsDraftMutation.isPending}
                      className="inline-flex items-center gap-1.5 border border-[#AEB5BB] bg-white px-2.5 py-1.5 text-xs font-semibold text-[#1F2933] hover:bg-[#F3F5F6] disabled:opacity-50">
                      <X className="h-3.5 w-3.5" /> Cancel
                    </button>
                    <button type="button" onClick={() => saveFormAsDraftMutation.mutate()} disabled={saveFormAsDraftMutation.isPending}
                      className="inline-flex items-center gap-1.5 border border-[#AEB5BB] bg-white px-2.5 py-1.5 text-xs font-semibold text-[#1F2933] hover:bg-[#F3F5F6] disabled:opacity-50">
                      {saveFormAsDraftMutation.isPending ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Save className="h-3.5 w-3.5" />}
                      Save draft
                    </button>
                    <button type="button" onClick={saveForm} disabled={updateFormMutation.isPending}
                      className="inline-flex items-center gap-1.5 bg-[#287EAD] px-3 py-1.5 text-xs font-semibold text-white hover:bg-[#1E6F99] disabled:opacity-50">
                      {updateFormMutation.isPending ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Check className="h-3.5 w-3.5" />}
                      Save form
                    </button>
                  </>
                )}
                {canManageDraft && (
                  <button
                    type="button"
                    onClick={() => {
                      if (window.confirm("Delete this requisition draft? It will be moved to Trash.")) {
                        deleteDraftMutation.mutate();
                      }
                    }}
                    disabled={deleteDraftMutation.isPending || updateFormMutation.isPending || saveFormAsDraftMutation.isPending}
                    className="inline-flex items-center gap-1.5 border border-red-300 bg-white px-2.5 py-1.5 text-xs font-semibold text-red-700 hover:bg-red-50 disabled:opacity-50"
                  >
                    {deleteDraftMutation.isPending ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Trash2 className="h-3.5 w-3.5" />}
                    Delete draft
                  </button>
                )}
              </div>
            </div>
            <div className="space-y-3 p-3">
              {budgetEnabled && formEditing && (() => {
                const budgetMeta = doc.metadata?.sunsystems?.budget ?? {};
                const amountField = budgetMeta.amount_field as string | undefined;
                const amount = amountField ? (formValues[amountField] ?? doc.amount ?? 0) : (doc.amount ?? 0);
                return (
                  <BudgetBanner
                    amount={amount as number | string}
                    budget={budgetMeta.limit ?? budgetMeta.budget ?? null}
                    currency={budgetMeta.currency ?? doc.currency ?? undefined}
                    accountCode={budgetMeta.account_code ?? undefined}
                  />
                );
              })()}
              <div id="requisition-printable" className="hidden requisition-print-source" aria-hidden="true">
                <PrintableRequisition
                  title="Travel Requisition and Authorisation Form"
                  reference={doc.reference_number || ""}
                  document={doc}
                  sections={(formData.sections ?? []) as Record<string, any>[]}
                  values={(formEditing ? formValues : (formData.values ?? {})) as Record<string, any>}
                  workflowSteps={workflowData?.steps ?? []}
                  printConfig={formData.print_config}
                  accountingPeriod={String((doc.metadata?.sunsystems as Record<string, any> | undefined)?.ui?.accountingPeriod ?? "")}
                  businessUnit={String((doc.metadata?.sunsystems as Record<string, any> | undefined)?.ui?.businessUnit ?? "")}
                />
              </div>
              <div ref={retirementFormRef} className="form-renderer bg-white px-4 py-3 sm:px-5 sm:py-4">
                <TemplateForm
                  sections={formData.sections ?? []}
                  values={formEditing ? formValues : (formData.values ?? {})}
                  validationIssues={formEditing ? missingFields : []}
                  onChange={(k, v, meta) => {
                    if (!meta?.isInternal) markFormDirty();
                    setFormValues((prev) => ({ ...prev, [k]: v }));
                  }}
                  readOnly={!formEditing}
                  documentId={doc.id}
                  documentStatus={step}
                  canEditConditionalSections={canEditConditionalSections()}
                  isRetirementSubmitter={isRetirementSubmitter}
                  retirementOnlyEdit={retirementOnlyEdit}
                  retirementSectionReadOnly={retirementSectionReadOnly}
                  onLaunchSignatureModal={(fieldKey?: string) => {
                    setTargetSignatureField(fieldKey ?? null);
                    setIsSigningOpen(true);
                  }}
                />
              </div>
            </div>
          </div>

          {showJournalXml && (
            <JournalPayloadModal
              documentId={doc.id}
              values={formEditing ? formValues : undefined}
              title={doc.title}
              availableStages={availableStages}
              initialStage={payloadInitialStage}
              onClose={() => setShowJournalXml(false)}
            />
          )}

          {/* Signature Modal */}
          {isSigningOpen && (
            <SignaturePlacementModal
              mode="form"
              formFields={detectedFormFields}
              targetFieldKey={targetSignatureField}
              confirmLabel="Apply to Form"
              onCancel={() => {
                setIsSigningOpen(false);
                setTargetSignatureField(null);
              }}
              onConfirm={(result) => {
                // Use the formFieldValues from the modal result if available
                const fieldValues = result.formFieldValues || {};
                const updates: Record<string, unknown> = {};

                // Apply form field values from modal
                Object.entries(fieldValues).forEach(([key, value]) => {
                  updates[key] = value;
                });

                // Also process items for signature styling
                result.items.forEach((item) => {
                  if (item.kind === "signature" && item.image_data) {
                    updates[item.field_key || ""] = item.image_data;
                    // Store styling metadata
                    updates[`${item.field_key || ""}_style`] = {
                      color: item.color,
                      fontSize: item.font_percent ? `${item.font_percent * 10}px` : '16px',
                      fontFamily: item.font_family || 'helvetica',
                      bold: item.bold,
                      italic: item.italic,
                    };
                  } else if (item.kind === "date" && item.date_iso) {
                    updates[item.field_key || ""] = item.date_iso;
                    updates[`${item.field_key || ""}_date`] = item.date_iso;
                  } else if (item.kind === "text" && item.text) {
                    updates[item.field_key || ""] = item.text;
                    updates[`${item.field_key || ""}_name`] = item.text;
                  }
                });

                setFormValues((prev) => ({ ...prev, ...updates }));
                markFormDirty();
                setIsSigningOpen(false);
                setTargetSignatureField(null);
              }}
              onApplyToForm={(fields) => {
                setFormValues((prev) => ({ ...prev, ...fields }));
                markFormDirty();
              }}
            />
          )}

          {/* ── Supplier Invoices & Quotations panel (RFQ stage) ── */}
          {String((formData as any)?.workflow_phase || "").toLowerCase() === "rfq" && (
            <InvoiceAttachmentsPanel
              documentId={doc.id}
              values={formData?.values ?? {}}
              onBeforeSend={async () => {
                if (!formDirtyRef.current) return;
                await formAutosave.finalizeNow();
                formDirtyRef.current = false;
                setFormIsDirty(false);
                void qc.invalidateQueries({ queryKey: ["forms"] });
                void qc.invalidateQueries({ queryKey: ["requisitions"] });
                qc.invalidateQueries({ queryKey: ["form", id] });
              }}
              onUpdated={() => qc.invalidateQueries({ queryKey: ["form", id] })}
            />
          )}

          {!hideWorkflowDiagnosticsInline && hasWorkflowDiagnostics && (
            <div className={cn("grid gap-3", isWorkflowActiveOrCompleted(step) && sunSystemsPostingEnabled ? "lg:grid-cols-2" : "")}>
              {isWorkflowActiveOrCompleted(step) && (
                <ApprovalStagesTable
                  steps={workflowData?.steps ?? []}
                  isLoading={workflowDataLoading}
                  phase={workflowData?.phase ?? doc.builder_workflow_phase}
                  retirementAwaitingSubmission={retirementAwaitingSubmission}
                  lpoAwaitingSubmission={Boolean(formData?.lpo_generation_ready)}
                />
              )}
              <JournalPostingCard
                documentId={doc.id}
                expectPosting={
                  sunSystemsPostingEnabled
                  && (
                    ["request_approved", "fully_approved"].includes(step)
                    || imprestPostingGateActive
                    || lpoPostingGateActive
                  )
                }
                watchKey={`${step}:${doc.updated_at}`}
                availableStages={availableStages}
              />
            </div>
          )}

          {hideWorkflowDiagnosticsInline && hasWorkflowDiagnostics && (
            <>
              {!hasStickyApprovalFooter && (
                <button
                  type="button"
                  onClick={() => setProcurementDiagnosticsOpen(true)}
                  title="Open workflow approvals and SunSystems posting details"
                  className="fixed z-[120] inline-flex items-center gap-2 border border-[#287EAD] bg-white px-3 py-2 text-xs font-semibold text-[#1E648A] shadow-lg transition hover:bg-[#EEF6FB]"
                  style={{ left: "calc(var(--procurement-sidebar-width, 16rem) + 0.75rem)", bottom: "1.5rem" }}
                >
                  <ListChecks className="h-4 w-4" />
                  Workflow details
                </button>
              )}

              {procurementDiagnosticsOpen && (
                <>
                  <div
                    className="fixed inset-0 z-[230] bg-black/35"
                    role="presentation"
                    onMouseDown={(event) => {
                      if (event.target === event.currentTarget) setProcurementDiagnosticsOpen(false);
                    }}
                  />
                  <aside
                    role="dialog"
                    aria-modal="true"
                    aria-labelledby="procurement-diagnostics-title"
                    className="fixed bottom-0 top-0 z-[240] flex flex-col border-l border-[#C8CDD2] bg-[#F5F7F8] shadow-2xl"
                    style={{
                      left: "var(--procurement-sidebar-width, 16rem)",
                      width: "min(38rem, calc(100vw - var(--procurement-sidebar-width, 16rem)))",
                    }}
                  >
                    <div className="flex items-center justify-between gap-3 border-b border-[#C8CDD2] bg-white px-4 py-3">
                      <div>
                        <h2 id="procurement-diagnostics-title" className="text-sm font-bold text-[#1F2933]">Workflow and posting details</h2>
                        <p className="mt-0.5 text-xs text-[#5E6870]">Approval progress and SunSystems results for this procurement.</p>
                      </div>
                      <button
                        type="button"
                        onClick={() => setProcurementDiagnosticsOpen(false)}
                        aria-label="Close workflow details"
                        className="flex h-8 w-8 shrink-0 items-center justify-center border border-[#C8CDD2] bg-white text-[#5E6870] hover:bg-[#F5F7F8]"
                      >
                        <X className="h-4 w-4" />
                      </button>
                    </div>
                    <div className="min-h-0 min-w-0 flex-1 space-y-3 overflow-x-hidden overflow-y-auto p-4">
                      {isWorkflowActiveOrCompleted(step) && (
                        <ApprovalStagesTable
                          steps={workflowData?.steps ?? []}
                          isLoading={workflowDataLoading}
                          phase={workflowData?.phase ?? doc.builder_workflow_phase}
                          retirementAwaitingSubmission={retirementAwaitingSubmission}
                          lpoAwaitingSubmission={Boolean(formData?.lpo_generation_ready)}
                        />
                      )}
                      {sunSystemsPostingEnabled && (
                        <JournalPostingCard
                          documentId={doc.id}
                          expectPosting={
                            ["request_approved", "fully_approved"].includes(step)
                            || imprestPostingGateActive
                            || lpoPostingGateActive
                          }
                          watchKey={`${step}:${doc.updated_at}`}
                          availableStages={availableStages}
                        />
                      )}
                    </div>
                  </aside>
                </>
              )}
            </>
          )}

        </div>


        {/* Side column — tabs (only shown when detailsOpen is true) */}
        {detailsOpen && (
          <div className="overflow-hidden border border-[#D7E2E9] bg-white shadow-[0_4px_18px_rgba(31,55,72,0.05)] lg:col-span-4">
            <div className="border-b border-[#E2EAF0] bg-[#FAFCFD] px-3 pt-2">
              <nav className="-mb-px flex flex-wrap gap-1">
                {tabs.map((tab) => (
                  <button key={tab.id} onClick={() => setActiveTab(tab.id)}
                    className={cn(
                      "whitespace-nowrap border-b-2 px-2.5 py-2 text-sm font-semibold transition-all",
                      activeTab === tab.id ? "border-[#287EAD] text-[#287EAD]" : "border-transparent text-[#5E6870] hover:border-[#C8CDD2] hover:text-[#1F2933]",
                    )}>
                    {tab.label}
                  </button>
                ))}
              </nav>
            </div>

            <div className="min-h-[24rem] bg-white p-4 sm:p-5">
              {activeTab === "details" && (
                <div className="grid grid-cols-[120px_1fr] gap-x-3 gap-y-3 text-sm">
                  <span className="text-[#5E6870]">Document Type</span>
                  <span className="font-semibold text-[#1F2933]">{doc.document_type?.name || "—"}</span>
                  <span className="text-[#5E6870]">Requester</span>
                  <span className="font-semibold text-[#1F2933]">{doc.uploaded_by?.full_name || doc.uploaded_by?.email || "—"}</span>
                  <span className="text-[#5E6870]">Amount</span>
                  <span className="font-semibold text-[#1F2933]">{doc.amount ? `${doc.currency ?? ""} ${Number(doc.amount).toLocaleString()}` : "—"}</span>
                  <span className="text-[#5E6870]">Document date</span>
                  <span className="text-[#1F2933]">{doc.document_date ? format(new Date(doc.document_date), "dd MMM yyyy") : "—"}</span>
                  <span className="text-[#5E6870]">Created</span>
                  <span className="text-[#1F2933]">{format(new Date(doc.created_at), "dd MMM yyyy, HH:mm")}</span>
                  <span className="text-[#5E6870]">Updated</span>
                  <span className="text-[#1F2933]">{format(new Date(doc.updated_at), "dd MMM yyyy, HH:mm")}</span>
                  <span className="text-[#5E6870]">Reference</span>
                  <span className="font-mono text-[#1F2933]">{doc.reference_number}</span>
                </div>
              )}

              {activeTab === "history" && (
                <div className="space-y-2">
                  {(doc.versions ?? []).length === 0 ? (
                    <p className="py-8 text-center text-sm text-[#5E6870]">No version history.</p>
                  ) : (
                    [...(doc.versions ?? [])].sort((a: any, b: any) => b.version_number - a.version_number).map((v: any) => (
                      <div key={v.id} className="flex items-center justify-between border border-[#E3E7EA] px-3 py-2 text-sm">
                        <div>
                          <p className="font-semibold text-[#1F2933]">v{v.version_number} — {v.file_name}</p>
                          <p className="text-xs text-[#5E6870]">{format(new Date(v.created_at), "dd MMM yyyy HH:mm")} · {formatBytes(v.file_size)}</p>
                        </div>
                      </div>
                    ))
                  )}
                </div>
              )}

              {activeTab === "comments" && (
                <div className="space-y-3">
                  <div className="max-h-64 space-y-2 overflow-y-auto">
                    {(!doc.comments || doc.comments.length === 0) && (
                      <p className="py-8 text-center text-sm text-[#5E6870]">No comments yet.</p>
                    )}
                    {doc.comments?.map((c: any) => (
                      <div key={c.id} className="border border-[#E3E7EA] p-2.5 text-sm">
                        <div className="flex items-center justify-between">
                          <span className="font-semibold text-[#1F2933]">{c.author.first_name} {c.author.last_name}</span>
                          <span className="text-xs text-[#5E6870]">{format(new Date(c.created_at), "dd MMM yyyy HH:mm")}</span>
                        </div>
                        <p className="mt-1 whitespace-pre-wrap text-[#1F2933]">{c.content}</p>
                      </div>
                    ))}
                  </div>
                  <textarea value={comment} onChange={(e) => setComment(e.target.value)} rows={3}
                    placeholder="Add a comment…" disabled={!canComment}
                    className="block w-full border border-[#AEB5BB] bg-white px-3 py-2 text-sm text-[#1F2933] focus:outline-none focus:ring-1 focus:ring-[#287EAD]" />
                  <button onClick={() => comment.trim() && commentMutation.mutate(comment.trim())}
                    disabled={!comment.trim() || commentMutation.isPending || !canComment}
                    className="inline-flex items-center gap-2 bg-[#287EAD] px-3 py-2 text-sm font-semibold text-white hover:bg-[#206D99] disabled:opacity-50">
                    {commentMutation.isPending && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                    <MessageSquare className="h-3.5 w-3.5" /> Add comment
                  </button>
                </div>
              )}

              {activeTab === "audit" && (
                <div className="space-y-3">
                  {auditLogs?.results?.length ? (
                    auditLogs.results.map((log: any) => (
                      <div key={log.id} className="flex gap-2 border-b border-[#E3E7EA] pb-2 text-sm">
                        <ShieldCheck className="mt-0.5 h-4 w-4 flex-shrink-0 text-[#287EAD]" />
                        <div className="min-w-0">
                          <p className="text-[#1F2933]">{log.summary || log.event}</p>
                          <p className="text-xs text-[#5E6870]">{format(new Date(log.timestamp), "dd MMM yyyy HH:mm:ss")}</p>
                        </div>
                      </div>
                    ))
                  ) : (
                    <p className="py-8 text-center text-sm text-[#5E6870]">No activity yet.</p>
                  )}
                  {auditCount > AUDIT_PAGE_SIZE && (
                    <div className="flex items-center justify-between border-t border-[#C8CDD2] pt-3 text-sm">
                      <span className="text-[#5E6870]">Page {auditPage} of {auditPages}</span>
                      <div className="flex gap-1.5">
                        <button onClick={() => setAuditPage((p) => Math.max(1, p - 1))} disabled={auditPage === 1}
                          className="border border-[#C8CDD2] bg-white px-3 py-1 disabled:opacity-40">Prev</button>
                        <button onClick={() => setAuditPage((p) => Math.min(auditPages, p + 1))} disabled={auditPage >= auditPages}
                          className="border border-[#C8CDD2] bg-white px-3 py-1 disabled:opacity-40">Next</button>
                      </div>
                    </div>
                  )}
                </div>
              )}
            </div>
          </div>
        )}
      </div>

        {hasStickyApprovalFooter && (
        <div ref={taskPanelRef} className="z-10 flex shrink-0 items-stretch border-t border-[#C8CDD2] bg-white">
          {hideWorkflowDiagnosticsInline && hasWorkflowDiagnostics && (
            <button
              type="button"
              onClick={() => setProcurementDiagnosticsOpen(true)}
              className="inline-flex shrink-0 items-center gap-2 border-r border-[#C8CDD2] bg-[#F7FAFC] px-4 text-xs font-semibold text-[#1E648A] transition hover:bg-[#EEF6FB]"
            >
              <ListChecks className="h-4 w-4" />
              Workflow details
            </button>
          )}
          <div className="min-w-0 flex-1">
          <Suspense fallback={<div className="px-4 py-3 text-xs text-[#5E6870]">Loading actions...</div>}>
            <WorkflowActionPanel
              task={activeTask}
              documentId={id!}
              disabledReason={formData?.booked_early?.reconciliation_pending
                && ["request", "rfq", "lpo", "retirement"].includes(String(formData.workflow_phase || "").toLowerCase())
                ? `Approval is paused until reconciliation for ${formData.booked_early.blocking_reference || "the earlier requisition"} is approved.`
                : undefined}
              reconciliationResolved={formData?.booked_early?.reason === "unreconciled_retirement"
                && formData.booked_early.reconciliation_pending === false}
              captureSignatureIfMissing={captureMappedSignatureIfMissing}
              hasMappedFormSignature={hasMappedFormSignature}
              variant="bar"
              onBeforeApprove={savePendingFormEditsBeforeApproval}
              onCompleted={(action) => {
                void qc.invalidateQueries({ queryKey: ["retirements"] });
                // Refresh behind the completion overlay. The query remains
                // enabled but stops polling while that overlay is displayed.
                void qc.invalidateQueries({
                  queryKey: ["form-workflow", id],
                  refetchType: "active",
                });
                // Only a successful approval can trigger a configured posting
                // checkpoint. Reject/return/hold must never show a posting
                // spinner for this step while the completion overlay opens.
                if (action !== "approve") {
                  setAwaitingLpo(false);
                  setAwaitingImprestPostSince(0);
                  setGateRetrying(false);
                  setWorkflowCompletionAction(action);
                  setWorkflowActionCompleted(true);
                  return;
                }
                setWorkflowCompletionAction(action);
                setWorkflowActionCompleted(false);
                const phase = String((formData as any)?.workflow_phase ?? doc?.builder_workflow_phase ?? "").toLowerCase();
                const lpoApprovalSteps = (workflowData?.steps ?? []).filter((step) =>
                  step.kind === "task"
                  && /^approver-\d+$/.test(step.id)
                  && (!step.phase || step.phase === "lpo"),
                );
                const activeOrder = activeTask?.step?.order ?? 0;
                const laterLpoStepExists = lpoApprovalSteps.some((step) =>
                  Number(step.id.slice("approver-".length)) > activeOrder,
                );
                const isLastLpoApprover = phase === "lpo"
                  && activeOrder > 0
                  && lpoApprovalSteps.some((step) => step.id === `approver-${activeOrder}`)
                  && !laterLpoStepExists;
                const isLpoGenerationApprover = Boolean((activeTask?.step as any)?.post_lpo_after_approval);
                const isLpoPreparationApprover = Boolean((activeTask?.step as any)?.prepare_lpo_after_approval);
                const isImprestPostingApprover = Boolean((activeTask?.step as any)?.post_imprest_request_after_approval);
                const retirementApprovalSteps = (workflowData?.steps ?? []).filter((step) =>
                  step.kind === "task"
                  && /^approver-\d+$/.test(step.id)
                  && (!step.phase || step.phase === "retirement"),
                );
                const laterRetirementStepExists = retirementApprovalSteps.some((step) =>
                  Number(step.id.slice("approver-".length)) > activeOrder,
                );
                const isLastRetirementApprover = phase === "retirement"
                  && activeOrder > 0
                  && retirementApprovalSteps.some((step) => step.id === `approver-${activeOrder}`)
                  && !laterRetirementStepExists;

                if (isLastRetirementApprover && retirementVoucherExpected) {
                  setAwaitingPaymentVoucher(true);
                  setPaymentVoucherGateDismissed(false);
                  setWorkflowActionCompleted(false);
                  void qc.invalidateQueries({ queryKey: ["form", id] });
                  return;
                }

                if (isLpoPreparationApprover) {
                  setAwaitingLpo(false);
                  setWorkflowActionCompleted(false);
                  void Promise.all([
                    qc.invalidateQueries({ queryKey: ["form", id] }),
                    qc.invalidateQueries({ queryKey: ["form-workflow", id] }),
                    qc.invalidateQueries({ queryKey: ["workflow", "my-tasks"] }),
                  ]);
                  return;
                }

                if (!isLpoGenerationApprover && !isLastLpoApprover) {
                  setAwaitingLpo(false);
                  if (isImprestPostingApprover) {
                    setWorkflowActionCompleted(false);
                    setAwaitingImprestPostSince(Date.now());
                    void qc.invalidateQueries({ queryKey: ["form", id] });
                    return;
                  }
                  setWorkflowActionCompleted(true);
                  return;
                }
                setAwaitingLpo(true);
                setGateRetrying(false);
                void qc.invalidateQueries({ queryKey: ["form", id] });
              }}
            />
          </Suspense>
        </div>
        </div>
      )}

      {(canResubmitAtBottom || showRetirementSubmit || canSubmitPreparedLpo) && (
        <div className="fixed bottom-6 right-6 z-[120] flex items-center gap-2">
          {canSubmitPreparedLpo && (
            <button
              type="button"
              onClick={() => submitPreparedLpoMutation.mutate()}
              disabled={submitPreparedLpoMutation.isPending}
              className="inline-flex items-center gap-2 rounded-full bg-[#287EAD] px-5 py-3 text-sm font-semibold text-white shadow-lg ring-1 ring-white/80 hover:bg-[#1E6F99] disabled:cursor-wait disabled:opacity-60"
            >
              {submitPreparedLpoMutation.isPending ? <Loader2 className="h-4 w-4 animate-spin" /> : <Send className="h-4 w-4" />}
              Submit for Approvals
            </button>
          )}
          {canResubmitAtBottom && (
            <button
              type="button"
              onClick={() => submitMutation.mutate({ workflowStage: procurementNextStage ?? undefined })}
              disabled={submitMutation.isPending}
              className="inline-flex items-center gap-2 rounded-full bg-[#287EAD] px-5 py-3 text-sm font-semibold text-white shadow-lg ring-1 ring-white/80 hover:bg-[#1E6F99] disabled:cursor-wait disabled:opacity-60"
            >
              {submitMutation.isPending ? <Loader2 className="h-4 w-4 animate-spin" /> : <Send className="h-4 w-4" />}
              Resubmit
            </button>
          )}
          {showRetirementSubmit && (
            <button
              type="button"
              onClick={() => setRetirementConfirmOpen(true)}
              disabled={submitMutation.isPending || !canSubmitRetirement}
              title={canSubmitRetirement ? "Submit this form to the configured Retirement workflow case" : "Available after LPO approval and on or after the configured travel return date"}
              className="inline-flex items-center gap-2 rounded-full bg-[#287EAD] px-5 py-3 text-sm font-semibold text-white shadow-lg ring-1 ring-white/80 hover:bg-[#1E6F99] disabled:cursor-not-allowed disabled:opacity-50"
            >
              {submitMutation.isPending ? <Loader2 className="h-4 w-4 animate-spin" /> : <Send className="h-4 w-4" />}
              Submit retirement
            </button>
          )}
        </div>
      )}

      {retirementConfirmOpen && (
        <div className="fixed inset-0 z-[240] flex items-center justify-center bg-slate-950/55 p-4" role="presentation" onMouseDown={(event) => { if (event.target === event.currentTarget) setRetirementConfirmOpen(false); }}>
          <div role="dialog" aria-modal="true" aria-labelledby="retirement-confirm-title" className="flex max-h-[90vh] w-full max-w-3xl flex-col overflow-hidden border border-[#C8D6E0] bg-white shadow-2xl">
            <div className="flex items-start justify-between gap-4 border-b border-[#DCE6ED] bg-[#F3F8FC] px-5 py-4">
              <div>
                <h2 id="retirement-confirm-title" className="text-lg font-bold text-[#1F2933]">Confirm retirement details</h2>
                <p className="mt-1 text-sm text-[#5E6870]">Review the retirement outcome and captured information before submitting.</p>
              </div>
              <button type="button" onClick={() => setRetirementConfirmOpen(false)} className="p-1.5 text-[#5E6870] hover:bg-white" aria-label="Close confirmation"><X className="h-5 w-5" /></button>
            </div>
            <div className="min-h-0 flex-1 space-y-5 overflow-y-auto p-5">
              <section className="border border-[#B9D9EA] bg-[#F5FAFD] p-4">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-xs font-semibold uppercase tracking-wide text-[#587081]">Retirement outcome</span>
                  <span className="border border-[#287EAD] bg-[#287EAD] px-3 py-1 text-xs font-bold text-white">{retirementReview.outcome}</span>
                </div>
                <p className="mt-2 text-sm text-[#334B5A]">{retirementReview.explanation}</p>
              </section>

              {retirementReview.fields.length > 0 && (
                <section>
                  <h3 className="mb-2 text-sm font-semibold text-[#1F2933]">Captured details</h3>
                  <dl className="grid gap-2 sm:grid-cols-2">
                    {retirementReview.fields.map((item) => (
                      <div key={item.label} className="min-w-0 border border-[#E1E8ED] px-3 py-2">
                        <dt className="text-[11px] font-semibold uppercase tracking-wide text-[#6B7C88]">{item.label}</dt>
                        <dd className="mt-1 break-words text-sm font-medium text-[#1F2933]">{item.value}</dd>
                      </div>
                    ))}
                  </dl>
                </section>
              )}

              {retirementReview.infoNotes.map((note, index) => (
                <section key={`retirement-note-${index}`} className="border border-[#B9D9EA] bg-[#F5FAFD] px-3 py-2.5 text-sm text-[#334B5A]">
                  <div className="mb-1 text-[11px] font-semibold uppercase tracking-wide text-[#587081]">Info note</div>
                  {note}
                </section>
              ))}

              {retirementReview.tables.map((table) => (
                <section key={table.label}>
                  <h3 className="mb-2 text-sm font-semibold text-[#1F2933]">{table.label}</h3>
                  <div className="overflow-x-auto border border-[#D8E2E9]">
                    {table.layout === "rows" ? (
                      <table className="w-full min-w-full table-fixed text-left text-xs">
                        <thead className="bg-[#F3F8FC]"><tr>
                          <th className="w-64 border-b border-r border-[#D8E2E9] px-3 py-2 font-semibold uppercase tracking-wide text-[#405767]">Field</th>
                          {table.rows.map((_, index) => <th key={index} className="border-b border-r border-[#D8E2E9] px-3 py-2 font-semibold uppercase tracking-wide text-[#405767]">{table.entryLabel} {index + 1}</th>)}
                        </tr></thead>
                        <tbody className="divide-y divide-[#E8EEF2]">
                          {table.rows.length ? table.columns.map((column) => (
                            <tr key={column.key}>
                              <th className="border-r border-[#D8E2E9] bg-[#F8FAFC] px-3 py-2.5 text-left font-semibold text-[#263746]">{column.label}</th>
                              {table.rows.map((row, index) => <td key={index} className="border-r border-[#E8EEF2] px-3 py-2.5 align-top text-[#263746]">{row[column.key] || "—"}</td>)}
                            </tr>
                          )) : <tr><td colSpan={1} className="px-3 py-3 text-center text-[#6B7C88]">No entries</td></tr>}
                        </tbody>
                      </table>
                    ) : (
                      <table className="min-w-full divide-y divide-[#D8E2E9] text-left text-xs">
                        <thead className="bg-[#F3F8FC]"><tr>{table.columns.map((column) => <th key={column.key} className="px-3 py-2 font-semibold text-[#405767]">{column.label}</th>)}</tr></thead>
                        <tbody className="divide-y divide-[#E8EEF2]">
                          {table.rows.length ? table.rows.map((row, index) => (
                            <tr key={index}>{table.columns.map((column) => <td key={column.key} className="max-w-xs px-3 py-2 align-top text-[#263746]">{row[column.key] || "—"}</td>)}</tr>
                          )) : <tr><td colSpan={Math.max(1, table.columns.length)} className="px-3 py-3 text-center text-[#6B7C88]">No entries</td></tr>}
                        </tbody>
                      </table>
                    )}
                  </div>
                </section>
              ))}

              <section>
                <h3 className="mb-2 text-sm font-semibold text-[#1F2933]">Supporting documents</h3>
                {retirementReview.attachments.length ? (
                  <ul className="space-y-1.5">{retirementReview.attachments.map((name, index) => <li key={`${name}-${index}`} className="flex items-start gap-2 border border-[#E1E8ED] px-3 py-2 text-sm text-[#334B5A]"><span className="mt-1 h-1.5 w-1.5 flex-shrink-0 bg-[#287EAD]" />{name}</li>)}</ul>
                ) : (
                  <p className="border border-dashed border-[#C8D6E0] px-3 py-3 text-sm text-[#6B7C88]">No supporting documents attached.</p>
                )}
              </section>
              <p className="text-xs text-[#6B7C88]">Confirming will submit this retirement to the configured approval workflow.</p>
            </div>
            <div className="flex justify-end gap-2 border-t border-[#E1E8ED] bg-[#FAFCFD] px-5 py-3">
              <button type="button" onClick={() => setRetirementConfirmOpen(false)} className="border border-[#C8D6E0] bg-white px-4 py-2 text-sm font-semibold text-[#405767] hover:bg-[#F3F8FC]">Back to form</button>
              <button type="button" disabled={submitMutation.isPending || !canSubmitRetirement || retirementReview.outcome === "Multiple outcomes selected" || retirementReview.outcome === "Outcome not selected"}
                onClick={() => { setRetirementConfirmOpen(false); submitMutation.mutate({ workflowStage: "retirement" }); }}
                className="inline-flex items-center gap-2 border border-[#287EAD] bg-[#287EAD] px-4 py-2 text-sm font-semibold text-white hover:bg-[#1E6F99] disabled:cursor-wait disabled:opacity-60">
                {submitMutation.isPending ? <Loader2 className="h-4 w-4 animate-spin" /> : <Send className="h-4 w-4" />}
                Confirm and submit
              </button>
            </div>
          </div>
        </div>
      )}

      {generatedLpoId && lpoModalOpen && !lpoMinimized && (
        <div className="fixed inset-0 z-[250] flex items-center justify-center bg-black/50 p-3 sm:p-6" role="dialog" aria-modal="true" aria-label={`LPO ${generatedLpoReference || "document"}`}>
          <div className="flex max-h-[94vh] w-full max-w-6xl flex-col overflow-hidden border border-[#AEB5BB] bg-white shadow-2xl">
            <div className="flex items-center justify-between gap-3 border-b border-[#C8CDD2] bg-[#F5F7F8] px-4 py-3">
              <div className="min-w-0">
                <h2 className="truncate text-sm font-bold text-[#1F2933]">Purchase Order {generatedLpoReference || "(pending SunSystems number)"}</h2>
                <p className="text-xs text-[#5E6870]">Generated LPO document</p>
              </div>
              <div className="flex shrink-0 items-center gap-2">
                {canSubmitPreparedLpo && (
                  <button
                    type="button"
                    onClick={() => submitPreparedLpoMutation.mutate()}
                    disabled={submitPreparedLpoMutation.isPending}
                    className="inline-flex items-center gap-1.5 border border-[#287EAD] bg-[#287EAD] px-3 py-2 text-xs font-semibold text-white hover:bg-[#1E6F99] disabled:cursor-wait disabled:opacity-60"
                  >
                    {submitPreparedLpoMutation.isPending && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                    Submit for Approvals
                  </button>
                )}
                {canDownloadLpo && (
                  <button type="button" onClick={() => void handleDownloadLpo()} className="inline-flex items-center gap-1.5 border border-[#287EAD] bg-[#287EAD] px-3 py-2 text-xs font-semibold text-white hover:bg-[#1E6F99]">
                    <Download className="h-3.5 w-3.5" /> Download PDF
                  </button>
                )}
                <button type="button" aria-label="Minimize LPO" onClick={() => setLpoMinimized(true)} className="border border-[#C8CDD2] bg-white p-2 text-[#35434D] hover:bg-[#E9EEF1]"><PanelRightClose className="h-4 w-4" /></button>
                <button type="button" aria-label="Close LPO" onClick={() => setLpoModalOpen(false)} className="border border-[#C8CDD2] bg-white p-2 text-[#35434D] hover:bg-[#E9EEF1]"><X className="h-4 w-4" /></button>
              </div>
            </div>
            <div className="min-h-[50vh] flex-1 bg-[#E9EEF1]">
              {lpoPdfUrl ? (
                <LpoPdfPreview
                  url={lpoPdfUrl}
                  title={`Purchase Order ${generatedLpoReference || "LPO"}`}
                  canPrint={canDownloadLpo}
                  onPrint={() => documentsAPI.filePrintEvent(generatedLpoId!).then(() => undefined)}
                />
              ) : lpoPdfQuery.isError || lpoPdfQuery.data?.preview_status === "failed" ? (
                <div className="flex h-[50vh] flex-col items-center justify-center gap-2 px-6 text-center text-sm text-[#5E6870]">
                  <p>{lpoPdfQuery.data?.preview_error || "Could not load the LPO PDF. Retry, or reload the page to try again."}</p>
                  <button type="button" onClick={retryLpoPreview} className="border border-[#AEB5BB] bg-white px-3 py-2 text-xs font-semibold text-[#1F2933] hover:bg-[#F5F7F8]">Retry preview</button>
                </div>
              ) : (
                <div className="flex h-[50vh] flex-col items-center justify-center gap-3 px-6 text-center text-sm text-[#46545E]">
                  <Loader2 className="h-6 w-6 animate-spin text-[#287EAD]" />
                  <p>Loading the LPO PDF.</p>
                </div>
              )}
            </div>
          </div>
        </div>
      )}

      {paymentVoucherId && paymentVoucherModalOpen && (
        <div className="fixed inset-0 z-[250] flex items-center justify-center bg-black/50 p-3 sm:p-6" role="dialog" aria-modal="true" aria-label={`Payment Voucher ${paymentVoucherReference || "document"}`}>
          <div className="flex max-h-[94vh] w-full max-w-6xl flex-col overflow-hidden border border-[#AEB5BB] bg-white shadow-2xl">
            <div className="flex items-center justify-between gap-3 border-b border-[#C8CDD1] bg-[#F5F7F8] px-4 py-3">
              <div className="min-w-0">
                <h2 className="truncate text-sm font-bold text-[#1F2933]">Payment Voucher {paymentVoucherReference || ""}</h2>
                <p className="text-xs text-[#5E6870]">Generated for retirement over-expenditure</p>
              </div>
              <div className="flex shrink-0 items-center gap-2">
                {canDownloadPaymentVoucher && (
                  <button type="button" onClick={() => void handleDownloadPaymentVoucher()} className="inline-flex items-center gap-1.5 border border-[#287EAD] bg-[#287EAD] px-3 py-2 text-xs font-semibold text-white hover:bg-[#1E6F99]">
                    <Download className="h-3.5 w-3.5" /> Download PDF
                  </button>
                )}
                <button type="button" aria-label="Close payment voucher" onClick={() => setPaymentVoucherModalOpen(false)} className="border border-[#C8CDD2] bg-white p-2 text-[#35434D] hover:bg-[#E9EEF1]"><X className="h-4 w-4" /></button>
              </div>
            </div>
            <div className="min-h-[50vh] flex-1 bg-[#E9EEF1]">
              {paymentVoucherPdfUrl ? (
                <LpoPdfPreview
                  url={paymentVoucherPdfUrl}
                  title={`Payment Voucher ${paymentVoucherReference || "PV"}`}
                  canPrint={canDownloadPaymentVoucher}
                  onPrint={() => documentsAPI.filePrintEvent(paymentVoucherId).then(() => undefined)}
                />
              ) : paymentVoucherPdfQuery.isError || paymentVoucherPdfQuery.data?.preview_status === "failed" ? (
                <div className="flex h-[50vh] flex-col items-center justify-center gap-2 px-6 text-center text-sm text-[#5E6870]">
                  <p>{paymentVoucherPdfQuery.data?.preview_error || "Could not load the payment voucher PDF. Retry, or reload the page to try again."}</p>
                  <button type="button" onClick={() => void paymentVoucherPdfQuery.refetch()} className="border border-[#AEB5BB] bg-white px-3 py-2 text-xs font-semibold text-[#1F2933] hover:bg-[#F5F7F8]">Retry preview</button>
                </div>
              ) : (
                <div className="flex h-[50vh] flex-col items-center justify-center gap-3 px-6 text-center text-sm text-[#46545E]">
                  <Loader2 className="h-6 w-6 animate-spin text-[#287EAD]" />
                  <p>Loading the payment voucher PDF.</p>
                </div>
              )}
            </div>
          </div>
        </div>
      )}

      {imprestPaymentVoucherId && imprestPaymentVoucherModalOpen && (
        <div className="fixed inset-0 z-[250] flex items-center justify-center bg-black/50 p-3 sm:p-6" role="dialog" aria-modal="true" aria-label={`Imprest Payment Voucher ${imprestPaymentVoucherReference || "document"}`}>
          <div className="flex max-h-[94vh] w-full max-w-6xl flex-col overflow-hidden border border-[#AEB5BB] bg-white shadow-2xl">
            <div className="flex items-center justify-between gap-3 border-b border-[#C8CDD1] bg-[#F5F7F8] px-4 py-3">
              <div className="min-w-0">
                <h2 className="truncate text-sm font-bold text-[#1F2933]">Imprest Payment Voucher {imprestPaymentVoucherReference || ""}</h2>
                <p className="text-xs text-[#5E6870]">Generated for the DSA advance journal</p>
              </div>
              <div className="flex shrink-0 items-center gap-2">
                {canDownloadImprestPaymentVoucher && (
                  <button type="button" onClick={() => void handleDownloadImprestPaymentVoucher()} className="inline-flex items-center gap-1.5 border border-[#287EAD] bg-[#287EAD] px-3 py-2 text-xs font-semibold text-white hover:bg-[#1E6F99]">
                    <Download className="h-3.5 w-3.5" /> Download PDF
                  </button>
                )}
                <button type="button" aria-label="Close Imprest payment voucher" onClick={() => setImprestPaymentVoucherModalOpen(false)} className="border border-[#C8CDD2] bg-white p-2 text-[#35434D] hover:bg-[#E9EEF1]"><X className="h-4 w-4" /></button>
              </div>
            </div>
            <div className="min-h-[50vh] flex-1 bg-[#E9EEF1]">
              {imprestPaymentVoucherPdfUrl ? (
                <LpoPdfPreview
                  url={imprestPaymentVoucherPdfUrl}
                  title={`Imprest Payment Voucher ${imprestPaymentVoucherReference || "PV"}`}
                  canPrint={canDownloadImprestPaymentVoucher}
                  onPrint={() => documentsAPI.filePrintEvent(imprestPaymentVoucherId).then(() => undefined)}
                />
              ) : imprestPaymentVoucherPdfQuery.isError || imprestPaymentVoucherPdfQuery.data?.preview_status === "failed" ? (
                <div className="flex h-[50vh] flex-col items-center justify-center gap-2 px-6 text-center text-sm text-[#5E6870]">
                  <p>{imprestPaymentVoucherPdfQuery.data?.preview_error || "Could not load the Imprest Payment Voucher PDF. Retry, or reload the page to try again."}</p>
                  <button type="button" onClick={() => void imprestPaymentVoucherPdfQuery.refetch()} className="border border-[#AEB5BB] bg-white px-3 py-2 text-xs font-semibold text-[#1F2933] hover:bg-[#F5F7F8]">Retry preview</button>
                </div>
              ) : (
                <div className="flex h-[50vh] flex-col items-center justify-center gap-3 px-6 text-center text-sm text-[#46545E]">
                  <Loader2 className="h-6 w-6 animate-spin text-[#287EAD]" />
                  <p>Loading the Imprest Payment Voucher.</p>
                </div>
              )}
            </div>
          </div>
        </div>
      )}

      {awaitingLpo && !lpoGateReady && (
        <PostingGateOverlay
          title={formData?.imprest_request_posting_required_for_lpo ? "LPO and Imprest posting in progress" : "LPO posting in progress"}
          pendingMessage={formData?.imprest_request_posting_required_for_lpo
            ? "Preparing the LPO and DSA Payment Voucher after both SunSystems postings complete…"
            : "Posting the prepared LPO to SunSystems and recording its purchase order number…"}
          failedPostings={failedCombinedLpoGatePostings}
          generationError={formData?.imprest_payment_voucher_status === "failed"
            ? `The DSA Payment Voucher could not be generated after several attempts. ${formData.imprest_payment_voucher_error || "The Imprest journal remains posted; request administrator review to retry voucher generation."}`
            : undefined}
          retrying={gateRetrying}
          onRetry={() => void retryGatePostings(failedCombinedLpoGatePostings)}
          onDismiss={dismissLpoGenerationGate}
        />
      )}

      {awaitingImprestPostSince > 0 && (
        <PostingGateOverlay
          title="Imprest posting in progress"
          pendingMessage="The workflow will advance after SunSystems confirms the posting."
          failedPostings={failedImprestGatePostings}
          retrying={gateRetrying}
          onRetry={() => void retryGatePostings(failedImprestGatePostings)}
          onDismiss={dismissImprestPostingGate}
        />
      )}

      {showPaymentVoucherGate && (
        <PostingGateOverlay
          title="Generating Payment Voucher"
          pendingMessage="Retirement approval is complete. The Payment Voucher is being generated from the posted retirement journal. This preview will open automatically when it is ready."
          failedPostings={failedRetirementGatePostings}
          generationError={formData?.retirement_payment_voucher_status === "failed"
            ? `The retirement Payment Voucher could not be generated after several attempts. ${formData.retirement_payment_voucher_error || "The retirement journal remains posted; request administrator review to retry voucher generation."}`
            : undefined}
          retrying={gateRetrying}
          onRetry={() => void retryGatePostings(failedRetirementGatePostings)}
          onDismiss={dismissPaymentVoucherGate}
        />
      )}

      {formData?.imprest_payment_voucher_status === "failed" && !imprestPaymentVoucherId && !awaitingLpo && (
        <div className="fixed bottom-4 right-4 z-[150] max-w-md border border-amber-300 bg-white px-4 py-3 shadow-lg" role="status">
          <p className="text-sm font-semibold text-amber-900">The DSA Payment Voucher could not be generated.</p>
          <p className="mt-1 text-xs text-[#5E6870]">The Imprest journal is posted. Voucher generation stopped after several attempts to avoid creating duplicates. Ask an administrator to review the voucher error and retry generation.</p>
        </div>
      )}

      {duplicateDateNotice?.travel_date === duplicateTravelDate && duplicateTravelDate && (
        <div className="fixed inset-0 z-[300] flex items-center justify-center bg-slate-950/45 px-4 py-6" onMouseDown={(event) => {
          if (event.target === event.currentTarget) return;
        }}>
          <div
            role="alertdialog"
            aria-modal="true"
            aria-labelledby="duplicate-travel-date-title"
            className="w-full max-w-md overflow-hidden border border-amber-200 bg-white shadow-2xl"
          >
            <div className="flex items-start gap-4 px-6 pt-6 pb-5">
              <div className="flex h-11 w-11 shrink-0 items-center justify-center bg-amber-100 text-amber-700">
                <Info className="h-5 w-5" aria-hidden="true" />
              </div>
              <div>
                <h2 id="duplicate-travel-date-title" className="text-base font-semibold text-slate-900">Check the travel start date</h2>
                <p className="mt-2 text-sm leading-relaxed text-slate-600">
                  You already have a requisition starting on <strong className="font-semibold text-slate-800">{duplicateDateNotice.travel_date}</strong>
                  {duplicateDateNotice.matches.length > 0 && <> ({duplicateDateNotice.matches.map((match) => match.reference_number).filter(Boolean).join(", ") || "another requisition"})</>}.
                </p>
                <p className="mt-2 text-sm leading-relaxed text-slate-600">Choose a different travel start date before submitting this requisition.</p>
              </div>
            </div>
            <div className="flex justify-end gap-2 border-t border-slate-100 bg-slate-50 px-6 py-4">
              <button
                type="button"
                onClick={() => {
                  duplicateNoticeDismissedDate.current = duplicateDateNotice.travel_date;
                  setDuplicateDateNotice(null);
                }}
                className="border border-slate-300 bg-white px-4 py-2.5 text-sm font-semibold text-slate-700 transition hover:bg-slate-100"
              >
                Dismiss
              </button>
            </div>
          </div>
        </div>
      )}

      {travelPolicyNotice && (
        <TravelPolicyNoticeModal
          message={travelPolicyNotice}
          onDismiss={() => setTravelPolicyNotice(null)}
          onRaiseAnyway={() => {
            setTravelPolicyNotice(null);
            submitMutation.mutate({ workflowStage: "requisition", allowUnreconciledRetirement: true });
          }}
          submitting={submitMutation.isPending}
        />
      )}

      {(reworkResubmitted || (workflowActionCompleted && !awaitingLpo && !showPaymentVoucherGate && !paymentVoucherId && !activeTask && (!generatedLpos.length || formData?.lpo_posting_complete))) && (
        <div className="fixed inset-0 z-[200] flex items-start justify-center bg-black/40 px-4 pt-[10vh]">
          <div
            role="alertdialog"
            aria-modal="true"
            aria-labelledby="workflow-complete-title"
            className="w-full max-w-sm border border-[#C8CDD2] bg-white shadow-2xl"
          >
            <div className="flex flex-col items-center px-6 pt-6 pb-5 text-center">
              {workflowCompletionAction === "reject" ? (
                <XCircle className="mb-3 h-10 w-10 text-rose-600" aria-hidden="true" />
              ) : (
                <CheckCircle2 className="mb-3 h-10 w-10 text-emerald-600" aria-hidden="true" />
              )}
              <h2 id="workflow-complete-title" className="text-sm font-bold text-[#1F2933]">
                {reworkResubmitted
                  ? "Form resubmitted"
                  : workflowCompletionAction === "reject"
                    ? "Workflow Rejected"
                    : workflowCompletionAction === "return"
                      ? "Form Sent Back"
                      : workflowCompletionAction === "hold"
                        ? "Task On Hold"
                        : workflowCompletionAction === "release"
                          ? "Task Reopened"
                          : "Action Completed Successfully"}
              </h2>
            </div>
            <div className="flex justify-center pb-5">
              <button
                type="button"
                onClick={() => void dismissWorkflowCompletion()}
                className="inline-flex items-center bg-[#287EAD] px-5 py-2 text-sm font-semibold text-white hover:bg-[#1E6F99] transition-colors"
              >
                OK
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
