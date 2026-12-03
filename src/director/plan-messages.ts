// MPR-302: the production plan's words, in English and Arabic. They load with the plan's own
// chunk, not the page's first bundle (MPR-209's budget); src/i18n.ts fills them the same way as
// every other message, and keeps the two the page shows before this chunk has loaded.
import { fillMessage, type Lang } from "../i18n.ts";

const en = {
  "plan.title": "Production plan",
  "plan.intro":
    "Nine stages from the brief to the export. You approve the script, the storyboard, the shot list and the sound; an agent can read this plan but cannot approve.",
  "plan.start": "Start production plan",
  "plan.refresh": "Refresh",
  "plan.unknown": "The production plan could not be read.",
  "plan.loading": "Reading the production plan…",
  "plan.done": "Every stage is done.",
  "plan.needs": "Needs: {items}",
  "plan.makes": "Makes: {items}",
  "plan.list.separator": ", ",
  "plan.stage.brief": "Brief",
  "plan.stage.script": "Script",
  "plan.stage.storyboard": "Storyboard",
  "plan.stage.shot_list": "Shot list",
  "plan.stage.model_selection": "Model selection",
  "plan.stage.generation": "Generation",
  "plan.stage.editing": "Editing",
  "plan.stage.sound": "Sound",
  "plan.stage.export": "Export",
  "plan.status.not_started": "Not started",
  "plan.status.pending": "Waiting for earlier stages",
  "plan.status.in_progress": "In progress",
  "plan.status.awaiting_human": "Waiting for your approval",
  "plan.status.completed": "Done",
  "plan.status.failed": "No longer matches the project",
  "plan.approval.notRequired": "No approval needed",
  "plan.approval.none": "Not approved yet",
  "plan.approval.awaiting": "Submitted, not approved yet",
  "plan.approval.approved": "Approved until {time}",
  "plan.approval.expired": "Approval expired at {time}",
  "plan.approval.stale": "Its approval no longer matches",
  "plan.stale.restored":
    "The workspace was restored or imported after it was approved.",
  "plan.stale.upstreamChanged":
    "An earlier stage was submitted again after it was approved.",
  "plan.stale.outputChanged": "What was approved has changed in the project.",
  "plan.produces.research_brief": "the brief",
  "plan.produces.script": "the script",
  "plan.produces.storyboard": "the storyboard",
  "plan.produces.shot_list": "the shot list",
  "plan.produces.budget_envelope": "the shot count and length",
  "plan.produces.route_plan": "the model choices",
  "plan.produces.takes": "a take for each shot",
  "plan.produces.picture_edit": "the picture edit",
  "plan.produces.final_cut": "the final cut",
  "plan.produces.export_manifest": "the export and its manifest",
  "plan.problem.STORY_MISSING": "The plan needs a project with one story.",
  "plan.problem.STORY_NOT_SINGLE":
    "The plan needs a project with exactly one story.",
  "plan.problem.BRIEF_EMPTY": "The story has no brief yet.",
  "plan.problem.SCRIPT_EMPTY": "A scene has no script yet.",
  "plan.problem.SCENE_WITHOUT_SHOTS": "A scene has no shots yet.",
  "plan.problem.SHOT_INTENT_MISSING":
    "A shot does not say yet what it is meant to show.",
  "plan.problem.TAKE_NOT_SELECTED": "A shot has no selected take.",
  "plan.problem.TAKE_MEDIA_NOT_READY":
    "A selected take's media is not ready in this project.",
  "plan.problem.NO_VIDEO_CLIP": "The timeline has no video clip yet.",
  "plan.problem.EXPORT_MANIFEST_MISSING":
    "No export of the current cut has a provenance manifest yet.",
  "plan.submit": "Submit for approval",
  "plan.markDone": "Mark done",
  "plan.approve": "Approve",
  "plan.submitAgain": "Submit again",
  "plan.confirm.title": "Approve {stage}",
  "plan.confirm.summary": "Version {hash}",
  "plan.envelope": "{shots} shots, {seconds} s in all",
  "plan.confirm.expiry": "The approval lasts",
  "plan.expiry.hour": "1 hour",
  "plan.expiry.day": "24 hours",
  "plan.expiry.week": "7 days",
  "plan.expiry.month": "30 days",
  "plan.confirm.approve": "Approve",
  "plan.confirm.cancel": "Cancel",
  "plan.agentCannotApprove":
    "Only a person in this browser can approve a stage; an agent cannot.",
  "plan.refused.stale":
    "The plan changed before your action arrived. It has been read again; check it and try again.",
  "plan.refused.changed":
    "What this stage is bound to has changed, so nothing was recorded. It has been read again.",
  "plan.refused.failed":
    "The action did not go through. Read the plan again and try again.",
  "plan.record.routes":
    "The model choices come from a route plan; plan the routes on the Generate page.",
  "plan.record.export":
    "Export the final cut on the Export page; its provenance manifest completes this stage.",
  "plan.record.generation":
    "Takes are made on the Generate page; this plan starts no generation.",
  "plan.acted.started": "The production plan started.",
  "plan.acted.submitted": "{stage} was submitted for approval.",
  "plan.acted.done": "{stage} is done.",
  "plan.acted.approved": "{stage} is approved.",
};

export type PlanKey = keyof typeof en;

// Arabic text is unreviewed until human gate H1 (MPR-606) and is listed in that review packet.
const ar: Record<PlanKey, string> = {
  "plan.title": "خطة الإنتاج",
  "plan.intro":
    "تسع مراحل من الموجز إلى التصدير. أنت من يعتمد النص والقصة المصورة وقائمة اللقطات والصوت؛ يستطيع الوكيل قراءة هذه الخطة لكنه لا يستطيع الاعتماد.",
  "plan.start": "ابدأ خطة الإنتاج",
  "plan.refresh": "تحديث",
  "plan.unknown": "تعذّرت قراءة خطة الإنتاج.",
  "plan.loading": "جارٍ قراءة خطة الإنتاج…",
  "plan.done": "اكتملت كل المراحل.",
  "plan.needs": "تحتاج إلى: {items}",
  "plan.makes": "تُنتج: {items}",
  "plan.list.separator": "، ",
  "plan.stage.brief": "الموجز",
  "plan.stage.script": "النص",
  "plan.stage.storyboard": "القصة المصورة",
  "plan.stage.shot_list": "قائمة اللقطات",
  "plan.stage.model_selection": "اختيار النماذج",
  "plan.stage.generation": "التوليد",
  "plan.stage.editing": "المونتاج",
  "plan.stage.sound": "الصوت",
  "plan.stage.export": "التصدير",
  "plan.status.not_started": "لم تبدأ",
  "plan.status.pending": "بانتظار المراحل السابقة",
  "plan.status.in_progress": "قيد العمل",
  "plan.status.awaiting_human": "بانتظار موافقتك",
  "plan.status.completed": "مكتملة",
  "plan.status.failed": "لم تعد مطابقة للمشروع",
  "plan.approval.notRequired": "لا تحتاج إلى موافقة",
  "plan.approval.none": "لم تُعتمد بعد",
  "plan.approval.awaiting": "مقدّمة ولم تُعتمد بعد",
  "plan.approval.approved": "معتمدة حتى {time}",
  "plan.approval.expired": "انتهت الموافقة في {time}",
  "plan.approval.stale": "لم تعد موافقتها مطابقة",
  "plan.stale.restored":
    "استُعيدت مساحة العمل أو استُوردت بعد اعتماد هذه المرحلة.",
  "plan.stale.upstreamChanged":
    "أُعيد تقديم مرحلة سابقة بعد اعتماد هذه المرحلة.",
  "plan.stale.outputChanged": "تغيّر في المشروع ما كان معتمدًا.",
  "plan.produces.research_brief": "الموجز",
  "plan.produces.script": "النص",
  "plan.produces.storyboard": "القصة المصورة",
  "plan.produces.shot_list": "قائمة اللقطات",
  "plan.produces.budget_envelope": "عدد اللقطات ومدتها",
  "plan.produces.route_plan": "اختيارات النماذج",
  "plan.produces.takes": "لقطة مأخوذة لكل لقطة",
  "plan.produces.picture_edit": "مونتاج الصورة",
  "plan.produces.final_cut": "النسخة النهائية",
  "plan.produces.export_manifest": "التصدير وبيانه",
  "plan.problem.STORY_MISSING": "تحتاج الخطة إلى مشروع فيه قصة واحدة.",
  "plan.problem.STORY_NOT_SINGLE": "تحتاج الخطة إلى مشروع فيه قصة واحدة فقط.",
  "plan.problem.BRIEF_EMPTY": "ليس للقصة موجز بعد.",
  "plan.problem.SCRIPT_EMPTY": "في القصة مشهد بلا نص بعد.",
  "plan.problem.SCENE_WITHOUT_SHOTS": "في القصة مشهد بلا لقطات بعد.",
  "plan.problem.SHOT_INTENT_MISSING":
    "في القصة لقطة لا تذكر بعد ما يُراد أن تُظهره.",
  "plan.problem.TAKE_NOT_SELECTED": "في القصة لقطة بلا لقطة مأخوذة مختارة.",
  "plan.problem.TAKE_MEDIA_NOT_READY":
    "وسائط لقطة مأخوذة مختارة ليست جاهزة في هذا المشروع.",
  "plan.problem.NO_VIDEO_CLIP": "ليس في الخط الزمني مقطع فيديو بعد.",
  "plan.problem.EXPORT_MANIFEST_MISSING":
    "لا يوجد بعد تصدير للنسخة الحالية معه بيان مصدر.",
  "plan.submit": "قدّمها للاعتماد",
  "plan.markDone": "علّمها مكتملة",
  "plan.approve": "اعتمد",
  "plan.submitAgain": "قدّمها مجددًا",
  "plan.confirm.title": "اعتماد {stage}",
  "plan.confirm.summary": "النسخة {hash}",
  "plan.envelope": "عدد اللقطات: {shots}، المدة الإجمالية: {seconds} ث",
  "plan.confirm.expiry": "مدة الاعتماد",
  "plan.expiry.hour": "ساعة واحدة",
  "plan.expiry.day": "24 ساعة",
  "plan.expiry.week": "7 أيام",
  "plan.expiry.month": "30 يومًا",
  "plan.confirm.approve": "اعتمد",
  "plan.confirm.cancel": "إلغاء",
  "plan.agentCannotApprove":
    "لا يعتمد المرحلة إلا شخص في هذا المتصفح؛ لا يستطيع الوكيل ذلك.",
  "plan.refused.stale":
    "تغيّرت الخطة قبل وصول إجرائك. أُعيدت قراءتها؛ راجعها وحاول مجددًا.",
  "plan.refused.changed":
    "تغيّر ما ترتبط به هذه المرحلة، فلم يُسجَّل شيء. أُعيدت قراءة الخطة.",
  "plan.refused.failed": "لم يتم الإجراء. أعد قراءة الخطة وحاول مجددًا.",
  "plan.record.routes":
    "تأتي اختيارات النماذج من خطة المسارات؛ خطّط المسارات في صفحة التوليد.",
  "plan.record.export":
    "صدّر النسخة النهائية من صفحة التصدير؛ يُكمل بيان مصدرها هذه المرحلة.",
  "plan.record.generation":
    "تُصنع اللقطات المأخوذة في صفحة التوليد؛ لا تبدأ هذه الخطة أي توليد.",
  "plan.acted.started": "بدأت خطة الإنتاج.",
  "plan.acted.submitted": "قُدّمت مرحلة {stage} للاعتماد.",
  "plan.acted.done": "اكتملت مرحلة {stage}.",
  "plan.acted.approved": "اعتُمدت مرحلة {stage}.",
};

export const PLAN_MESSAGES: Record<Lang, Record<PlanKey, string>> = { en, ar };

/** A plan message in the language, filled and isolated as translate() fills the page's own. */
export function planTranslate(
  lang: Lang,
  key: PlanKey,
  vars: Record<string, string | number> = {},
) {
  return fillMessage(
    lang,
    PLAN_MESSAGES[lang][key] ?? PLAN_MESSAGES.en[key] ?? key,
    vars,
  );
}
