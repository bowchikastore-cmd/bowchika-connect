import {indiaTime} from "../india-time";
import {useVisibleRefresh} from "../use-visible-refresh";
import { MessagePreview } from "../MessagePreview";
import { inputMap } from "../composer";
import {refreshOwnerFeed} from "../owner-feed.server";
import {readSnapshot} from "../inbox-read.server";
import { useEffect, useRef, useState } from "react";
import type { ActionFunctionArgs, LoaderFunctionArgs } from "react-router";
import {
  Link,
  Form,
  useFetcher,
  useLoaderData,
  useNavigate,
  useRevalidator,
} from "react-router";
import { Prisma } from "@prisma/client";
import type { WhatsAppConversation } from "@prisma/client";
import { createPortal } from "react-dom";
import { useActionToast } from "../Toast";
import { magneticMove, resetMotion } from "../ui-motion";
import type {
  WhatsAppTemplateInput,
  WhatsAppTemplateRequirements,
} from "../whatsapp-shared";
import prisma from "../db.server";
import { authenticate } from "../shopify.server";
import {
  isInsideCustomerServiceWindow,
  buildWhatsAppTemplatePayload,
  buildWhatsAppTextPayload,
  getTemplateBodyParameterCount,
  getWhatsAppTemplateRequirements,
  normalizeE164Phone,
  parseWhatsAppTemplateInput,
} from "../whatsapp-shared";
import {
  getConfiguredWhatsAppShop,
  getWhatsAppConfig,
  sendAndPersistWhatsAppMessage,
  getWhatsAppTestRecipient,
  getWhatsAppDeliverySettings,
  isWhatsAppTestSendingEnabled,
  isWhatsAppWebhookConfigurationComplete,
  whatsAppApiErrorMessage,
  WhatsAppConfigurationError,
} from "../whatsapp.server";

const json = (body: object, status = 200) =>
  Response.json(body, { status });

type InboxActionData = {
  error?: string;
  success?: string;
  messageId?: string;
  conversationId?: string;
};

const formText = (formData: FormData, key: string) =>
  String(formData.get(key) ?? "").trim();

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const { session } = await authenticate.admin(request);
  const syncDelayed=await refreshOwnerFeed(session.shop).then(()=>false,()=>true);
  const url=new URL(request.url);
  const selectedId=url.searchParams.get("conversation");
  const conversationSearch=(url.searchParams.get("q")??"").trim().slice(0,120);
  const conversationPage=Math.min(1000,Math.max(1,Math.floor(Number(url.searchParams.get("page"))||1)));
  const pageSize=30;
  const beforeRaw=url.searchParams.get("before")??"";
  const beforeId=(url.searchParams.get("beforeId")??"").slice(0,128);
  const before=beforeRaw?new Date(beforeRaw):null;
  const cursor=before && Number.isFinite(before.getTime()) && beforeId?before:null;
  const match={contains:conversationSearch,...(process.env.DATABASE_URL?.startsWith("postgres")?{mode:"insensitive" as const}:{})};
  const [conversations, approvedTemplates] = await Promise.all([
    prisma.whatsAppConversation.findMany({
      where: { shop: session.shop, isDemo: false, ...(conversationSearch?{OR:[{customerName:match},{phoneNumber:match}]}:{}) },
      orderBy: [{ lastMessageAt: "desc" }, { id: "desc" }],
      skip:(conversationPage-1)*pageSize,
      take: pageSize+1,
      select: {
        id: true,
        phoneNumber: true,
        customerName: true,
        lastMessageAt: true,
        lastInboundAt: true,
        unreadCount: true,
        updatedAt: true,
      },
    }),
    prisma.approvedWhatsAppTemplate.findMany({
      where: { shop: session.shop },
      orderBy: [{ name: "asc" }, { language: "asc" }],
      select: {
        id: true,
        name: true,
        language: true,
        category: true,
        components: true,
      },
    }),
  ]);
  const hasMoreConversations=conversations.length>pageSize;
  if(hasMoreConversations)conversations.pop();
  const selectedConversation =
    conversations.find((conversation) => conversation.id === selectedId) ??
    (selectedId ? await prisma.whatsAppConversation.findFirst({where:{id:selectedId,shop:session.shop,isDemo:false},select:{id:true,phoneNumber:true,customerName:true,lastMessageAt:true,lastInboundAt:true,unreadCount:true,updatedAt:true}}):null) ??
    null;
  const messages = selectedConversation
    ? await prisma.whatsAppMessage.findMany({
        where: {
          shop: session.shop,
          conversationId: selectedConversation.id,
          ...(cursor?{OR:[{createdAt:{lt:cursor}},{createdAt:cursor,id:{lt:beforeId}}]}:{}),
        },
        orderBy: [{createdAt:"desc"},{id:"desc"}],
        take: 31,
        select: {
          id: true,
          direction: true,
          type: true,
          text: true,
          status: true,
          createdAt: true,
        },
      })
    : [];
  const hasOlder=messages.length>30;
  if(hasOlder) messages.pop();
  messages.reverse();
  const oldest=messages[0];
  const historyParams=new URLSearchParams({conversation:selectedConversation?.id??"",q:conversationSearch,page:String(conversationPage)});
  const latestHistoryUrl="/app/inbox?"+historyParams.toString();
  if(oldest){historyParams.set("before",oldest.createdAt.toISOString());historyParams.set("beforeId",oldest.id);}
  const olderHistoryUrl=hasOlder?"/app/inbox?"+historyParams.toString():null;

  let metaConfigured = true;
  try {
    getWhatsAppConfig();
  } catch (error) {
    if (!(error instanceof WhatsAppConfigurationError)) throw error;
    metaConfigured = false;
  }
  const testRecipientPhone = getWhatsAppTestRecipient();
  const configuredShopDomain = getConfiguredWhatsAppShop();
  const activeShopDomain = session.shop.toLowerCase();
  const tenantBound = configuredShopDomain === activeShopDomain;
  const configuredPhoneNumberId =
    process.env.WHATSAPP_PHONE_NUMBER_ID?.trim() ?? "";
  const webhookVerified = Boolean(
    configuredPhoneNumberId &&
      (await prisma.whatsAppWebhookVerification.findFirst({
        where: {
          shop: session.shop,
          phoneNumberId: configuredPhoneNumberId,
        },
        select: { shop: true },
      })),
  );
  const testRecipientConversation = testRecipientPhone
    ? await prisma.whatsAppConversation.findUnique({
        where: {
          shop_phoneNumber: {
            shop: session.shop,
            phoneNumber: testRecipientPhone,
          },
        },
        select: { id: true, lastInboundAt: true, isDemo: true },
      })
    : null;
  const delivery = await getWhatsAppDeliverySettings(prisma, session.shop);
  const testSendingReady =
    delivery.master && isWhatsAppTestSendingEnabled() &&
    isWhatsAppWebhookConfigurationComplete() &&
    metaConfigured &&
    tenantBound &&
    webhookVerified &&
    approvedTemplates.length > 0 &&
    Boolean(testRecipientConversation?.lastInboundAt) &&
    testRecipientConversation?.isDemo === false;

  return {
    conversations, syncDelayed,
    selectedConversation,
    messages,
    conversationSearch, conversationPage, hasMoreConversations, olderHistoryUrl, latestHistoryUrl, olderPage:Boolean(cursor),
    approvedTemplates: approvedTemplates.map((template) => {
      try {
        return {
          ...template,
          requirements: getWhatsAppTemplateRequirements(template.components),
          bodyParameterCount: getTemplateBodyParameterCount(template.components),
          componentError: null,
        };
      } catch {
        return {
          ...template,
          requirements: null,
          bodyParameterCount: null,
          componentError: "Template definition is invalid; sync templates again.",
        };
      }
    }),
    testRecipientPhone,
    testRecipientHasInbound:
      Boolean(testRecipientConversation?.lastInboundAt) &&
      testRecipientConversation?.isDemo === false,
    testSendingReady,
    // Keep the UI's explicit live-sending switch in sync with the server gate.
    inboxSendingOptIn: delivery.inbox,
    // Outbound Cloud API sends only need valid credentials and the correct shop.
    // Webhook verification is required for inbound messages and delivery-status updates,
    // but must not block a customer-initiated template send.
    inboxSendingReady:
      delivery.inbox &&
      metaConfigured &&
      tenantBound,
    now: new Date().toISOString(),
  };
};

export const action = async ({ request }: ActionFunctionArgs) => {
  const { session } = await authenticate.admin(request);
  const formData = await request.formData();
  const intent = formText(formData, "intent");

  if (intent === "mark-read") {
    const conversationId = formText(formData, "conversationId");
    const result=await readSnapshot(prisma,session.shop,conversationId,formText(formData,"version"),Number(formText(formData,"unread")));
    if(result==="invalid")return json({error:"Open the latest messages to mark this chat as read."},400);
    if(result==="stale")return json({stale:true});
    return json({success:"Conversation marked as read.",receipt:result,conversationId});
  }

  if (
    intent !== "send-reply" &&
    intent !== "send-template" &&
    intent !== "start-new-chat"
  ) {
    return json({ error: "Unsupported inbox action." }, 400);
  }

  const isStartNewChat = intent === "start-new-chat";
  const isTemplate = intent !== "send-reply";
  let recipientPhone: string;
  let conversation: WhatsAppConversation | null = null;
  let template: {
    name: string;
    language: string;
    category: string;
    components: string;
  } | null =
    null;
  let templateInput: ReturnType<typeof parseWhatsAppTemplateInput> | null = null;
  let text = "";
  if (isStartNewChat) {
    const rawRecipient = formText(formData, "recipientPhone");
    const normalizedRecipient = normalizeE164Phone(rawRecipient);
    if (!normalizedRecipient) {
      return json(
        { error: "Enter a valid international phone number including its country code." },
        400,
      );
    }
    recipientPhone = normalizedRecipient;
  } else {
    const conversationId = formText(formData, "conversationId");
    if (!conversationId) {
      return json({ error: "Choose a conversation first." }, 400);
    }
    const foundConversation = await prisma.whatsAppConversation.findFirst({
      where: { id: conversationId, shop: session.shop, isDemo: false },
    });
    if (!foundConversation) {
      return json({ error: "That conversation was not found for this shop." }, 404);
    }
    conversation = foundConversation;
    recipientPhone = foundConversation.phoneNumber;
  }

  if (isTemplate) {
    const templateId = formText(formData, "templateId");
    if (!templateId) return json({ error: "Choose an approved template." }, 400);
    template = await prisma.approvedWhatsAppTemplate.findFirst({
      where: { id: templateId, shop: session.shop },
      select: {
        name: true,
        language: true,
        category: true,
        components: true,
      },
    });
    if (!template) {
      return json({ error: "Choose an approved template synced for this shop." }, 400);
    }
    try {
      templateInput = parseWhatsAppTemplateInput(
        formText(formData, "templateInput"),
        template.components,
      );
    } catch (error) {
      return json(
        { error: error instanceof Error ? error.message : "Invalid template inputs." },
        400,
      );
    }
    text = `Template: ${template.name} · ${template.language}${
      templateInput.preview ? `\n${templateInput.preview}` : ""
    }`;
    if (formText(formData, "confirmRecipientOptIn") !== "yes") {
      return json(
        {
          error:
            "Confirm that this recipient explicitly opted in to receive WhatsApp messages from this business.",
        },
        400,
      );
    }
  } else {
    text = formText(formData, "text");
    if (!text || text.length > 4096) {
      return json({ error: "Enter a reply between 1 and 4,096 characters." }, 400);
    }
    if (
      conversation &&
      !isInsideCustomerServiceWindow(conversation.lastInboundAt)
    ) {
      return json(
        { error: "The 24-hour customer-service window has closed. Send an approved template instead." },
        400,
      );
    }
  }

  const clientRequestId = formText(formData, "clientRequestId");
  if (
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
      clientRequestId,
    )
  ) {
    return json(
      { error: "Refresh the Inbox and retry; the send request identifier is invalid." },
      400,
    );
  }


  const delivery = await getWhatsAppDeliverySettings(prisma, session.shop);
  if (!delivery.master) return json({ error: "WhatsApp sending is turned off in Settings." }, 403);
  const inboxSending = delivery.inbox;
  if (isStartNewChat && !inboxSending) {
    return json({ error: "Starting new chats is disabled for live sending." }, 403);
  }

  let config;
  try {
    config = getWhatsAppConfig();
  } catch (error) {
    return json({ error: whatsAppApiErrorMessage(error) }, 503);
  }

  // Sending outbound messages does not depend on webhook verification.
  // The webhook is still required to receive customer messages and delivery statuses.
  if (getConfiguredWhatsAppShop() !== session.shop) {
    return json(
      { error: "The configured WhatsApp shop does not match this Shopify store." },
      403,
    );
  }

  if (!inboxSending) {
    const configuredRecipient = getWhatsAppTestRecipient();
    const normalizedRecipient = normalizeE164Phone(
      formText(formData, "testRecipientPhone"),
    );
    const testConversation = configuredRecipient
      ? await prisma.whatsAppConversation.findUnique({
          where: {
            shop_phoneNumber: {
              shop: session.shop,
              phoneNumber: configuredRecipient,
            },
          },
        })
      : null;
    if (
      !isWhatsAppTestSendingEnabled() ||
      normalizedRecipient !== configuredRecipient ||
      !testConversation ||
      !conversation ||
      testConversation.id !== conversation.id ||
      testConversation.isDemo ||
      !testConversation.lastInboundAt
    ) {
      return json(
        {
          error:
            "Test sending is locked. Configure the allow-listed phone, verify Meta's webhook, and receive a real inbound message from that phone.",
        },
        403,
      );
    }
    if (
      !isTemplate &&
      !isInsideCustomerServiceWindow(testConversation.lastInboundAt)
    ) {
      return json(
        { error: "The 24-hour customer-service window has closed. Send an approved template instead." },
        400,
      );
    }
  }

  const messageType = isTemplate ? "TEMPLATE" : "TEXT";
  let payload: Record<string, unknown>;
  if (!isTemplate) {
    payload = buildWhatsAppTextPayload(recipientPhone, text);
  } else {
    if (!template || !templateInput) {
      return json({ error: "Choose an approved template for this shop." }, 400);
    }
    payload = buildWhatsAppTemplatePayload(
      recipientPhone,
      template.name,
      template.language,
      templateInput.components,
    );
  }

  let sendResult;
  try {
    const latestDelivery = await getWhatsAppDeliverySettings(prisma, session.shop);
    if (!latestDelivery.master || (inboxSending && !latestDelivery.inbox)) return json({ error: "WhatsApp sending was turned off in Settings." }, 403);
    if(isTemplate){
      const suppressed=await prisma.whatsAppContactSuppression.findUnique({
        where:{shop_phoneNumber:{shop:session.shop,phoneNumber:recipientPhone}},select:{id:true}
      });
      if(suppressed)return json({error:"This number opted out. Templates are blocked until consent is renewed."},403);
    }
    sendResult = await sendAndPersistWhatsAppMessage(
      prisma,
      config,
      payload,
      {
        shop: session.shop,
        phoneNumber: recipientPhone,
        ...(conversation ? { conversationId: conversation.id } : {}),
        clientRequestId,
        type: messageType,
        text,
      },
    );
  } catch (error) {
    if (
      error instanceof Prisma.PrismaClientKnownRequestError &&
      error.code === "P2002"
    ) {
      return json(
        { error: "This send request was already recorded; use a new request to send another message." },
        409,
      );
    }
    throw error;
  }
  if (sendResult.error) {
    return json(
      {
        error: `${whatsAppApiErrorMessage(sendResult.error)} Check the Inbox before retrying if Meta's response timed out.`,
        messageId: sendResult.pendingMessage.messageId,
        conversationId: sendResult.pendingMessage.conversationId,
      },
      502,
    );
  }
  return json({
    success: "Message accepted by Meta.",
    messageId: sendResult.pendingMessage.messageId,
    conversationId: sendResult.pendingMessage.conversationId,
  });
};

type TemplateOption = Awaited<ReturnType<typeof loader>>["approvedTemplates"][number];

function TemplateInputFields({
  template,
  input,
  onChange,
  disabled,
  idPrefix,
  showPreview = true,
}: {
  template: TemplateOption | undefined;
  input: WhatsAppTemplateInput;
  onChange: (next: WhatsAppTemplateInput) => void;
  disabled: boolean;
  idPrefix: string;
  showPreview?: boolean;
}) {
  const requirements: WhatsAppTemplateRequirements | null =
    template?.requirements ?? null;
  const values=requirements?inputMap(requirements,input):{};
  let validationMessage = "";
  if (template && requirements) {
    try {
      parseWhatsAppTemplateInput(
        JSON.stringify(input),
        template.components,
      );
    } catch (error) {
      validationMessage =
        error instanceof Error ? error.message : "Complete all required template fields.";
    }
  }

  const updateBody = (index: number, value: string) => {
    const body = [...(input.body ?? [])];
    body[index] = value;
    onChange({ ...input, body });
  };
  const updateHeaderText = (index: number, value: string) => {
    const header = input.header?.format === "TEXT" ? input.header : { format: "TEXT" as const };
    const values = [...(header.values ?? [])];
    values[index] = value;
    onChange({ ...input, header: { ...header, values } });
  };
  const updateImageHeader = (
    field: "mediaType" | "value",
    value: string,
  ) => {
    const header = input.header?.format === "IMAGE" ? input.header : { format: "IMAGE" as const };
    onChange({ ...input, header: { ...header, [field]: value } as WhatsAppTemplateInput["header"] });
  };
  const updateButton = (buttonIndex: number, parameterIndex: number, value: string) => {
    const buttons = { ...(input.buttons ?? {}) };
    const values = [...(buttons[String(buttonIndex)] ?? [])];
    values[parameterIndex] = value;
    buttons[String(buttonIndex)] = values;
    onChange({ ...input, buttons });
  };

  return (
    <>
      <input
        type="hidden"
        name="templateInput"
        value={JSON.stringify(input)}
      />
      {template?.componentError && (
        <p className="bc-inbox-error" role="alert">{template.componentError}</p>
      )}
      {requirements?.unsupported && (
        <p className="bc-inbox-error" role="alert">{requirements.unsupported}</p>
      )}
      {requirements?.header?.format === "TEXT" &&
        requirements.header.variables.map((variable, index) => (
          <label className="bc-template-input" key={`header-${variable.key}`}>
            Text header · {variable.label}
            <input
              type="text"
              value={input.header?.format === "TEXT" ? input.header.values?.[index] ?? "" : ""}
              maxLength={1024}
              required
              disabled={disabled}
              onChange={(event) => updateHeaderText(index, event.target.value)}
            />
          </label>
        ))}
      {requirements?.header?.format === "IMAGE" && (
        <div className="bc-template-input">
          <label htmlFor={`${idPrefix}-header-source`}>Image header source</label>
          <select
            id={`${idPrefix}-header-source`}
            value={input.header?.format === "IMAGE" ? input.header.mediaType ?? "" : ""}
            required
            disabled={disabled}
            onChange={(event) => updateImageHeader("mediaType", event.target.value)}
          >
            <option value="">Choose image source</option>
            <option value="url">Public HTTPS image URL</option>
            <option value="id">WhatsApp media ID</option>
          </select>
          <label htmlFor={`${idPrefix}-header-image`}>
            {input.header?.format === "IMAGE" && input.header.mediaType === "id"
              ? "Image media ID"
              : "Image URL"}
          </label>
          <input
            id={`${idPrefix}-header-image`}
            type="text"
            value={input.header?.format === "IMAGE" ? input.header.value ?? "" : ""}
            placeholder={input.header?.format === "IMAGE" && input.header.mediaType === "id" ? "Numeric WhatsApp media ID" : "https://…"}
            maxLength={2048}
            required
            disabled={disabled}
            onChange={(event) => updateImageHeader("value", event.target.value)}
          />
          <p className="bc-inbox-hint">
            A URL must be publicly fetchable by Meta over HTTPS. Media IDs must belong to the configured WhatsApp Cloud API phone number.
          </p>
        </div>
      )}
      {requirements?.bodyVariables.map((variable, index) => (
        <label className="bc-template-input" key={`body-${variable.key}`}>
          Body · {variable.label}
          <input
            type="text"
            value={input.body?.[index] ?? ""}
            maxLength={1024}
            required
            disabled={disabled}
            onChange={(event) => updateBody(index, event.target.value)}
          />
        </label>
      ))}
      {requirements?.buttons.map((button) =>
        button.variables.map((variable, index) => (
          <label
            className="bc-template-input"
            key={`button-${button.index}-${variable.key}`}
          >
            Button URL · {button.label} · {variable.label}
            <input
              type="text"
              value={input.buttons?.[String(button.index)]?.[index] ?? ""}
              maxLength={1024}
              required
              disabled={disabled}
              onChange={(event) =>
                updateButton(button.index, index, event.target.value)
              }
            />
          </label>
        )),
      )}
      {showPreview && requirements && template && !requirements.unsupported && (
        <div className="bc-template-preview" aria-live="polite">
          <MessagePreview content={requirements} resolve={key=>values[key]}
            image={input.header?.mediaType==="url"?input.header.value:undefined}/>
          {validationMessage && (
            <p className="bc-template-preview-hint">{validationMessage}</p>
          )}
        </div>
      )}
      {!showPreview && validationMessage && <p className="bc-template-validation" role="status">{validationMessage}</p>}
    </>
  );
}

export default function InboxPage() {
  const {
    conversations, syncDelayed,
    selectedConversation,
    messages,
    conversationSearch, conversationPage, hasMoreConversations, olderHistoryUrl, latestHistoryUrl, olderPage,
    approvedTemplates,
    testRecipientPhone,
    testRecipientHasInbound,
    testSendingReady,
    inboxSendingOptIn,
    inboxSendingReady,
  } = useLoaderData<typeof loader>();
  const actionFetcher = useFetcher<InboxActionData>();
  const readFetcher=useFetcher<{receipt?:string;conversationId?:string;error?:string}>();
  const historyRef=useRef<HTMLDivElement>(null);
  const seenVersion=useRef("");
  const nearBottom=useRef(true);
  const unread=selectedConversation?.unreadCount ?? 0;
  const version=selectedConversation?.updatedAt.toISOString() ?? "";
  const activeId=selectedConversation?.id;
  const newChatFetcher = useFetcher<InboxActionData>();
  const revalidator = useRevalidator();
  useActionToast(actionFetcher.data);
  useActionToast(newChatFetcher.data);
  const navigate = useNavigate();
  const newChatDialogRef = useRef<HTMLDialogElement>(null);
  const handledNewChatMessageRef = useRef<string | null>(null);
  const [mode, setMode] = useState<"reply" | "template">("reply");
  const [templateId, setTemplateId] = useState("");
  const [newChatOpen, setNewChatOpen] = useState(false);
  const [newChatTemplateId, setNewChatTemplateId] = useState("");
  const [newChatRecipient, setNewChatRecipient] = useState("");
  const [newChatInput, setNewChatInput] = useState<WhatsAppTemplateInput>({});
  const [newChatRequestId, setNewChatRequestId] = useState("");
  const [testRecipientInput, setTestRecipientInput] = useState(
    testRecipientPhone ?? selectedConversation?.phoneNumber ?? "",
  );
  const [clientRequestId, setClientRequestId] = useState("");
  const [replyText, setReplyText] = useState("");
  const [replyTemplateInput, setReplyTemplateInput] = useState<WhatsAppTemplateInput>({});
  const composingConversation=useRef(activeId);
  useEffect(()=>{
    if(composingConversation.current===activeId)return;
    composingConversation.current=activeId;
    setReplyText("");setReplyTemplateInput({});setTemplateId("");setMode("reply");
    setClientRequestId(globalThis.crypto.randomUUID());
  },[activeId]);
  useEffect(() => {
    if (!clientRequestId) {
      setClientRequestId(globalThis.crypto.randomUUID());
    }
  }, [clientRequestId]);
  useEffect(() => {
    if (!newChatRequestId) setNewChatRequestId(globalThis.crypto.randomUUID());
  }, [newChatRequestId]);
  useEffect(() => {
    setTestRecipientInput(
      testRecipientPhone ?? selectedConversation?.phoneNumber ?? "",
    );
  }, [selectedConversation?.id, selectedConversation?.phoneNumber, testRecipientPhone]);
  useEffect(() => {
    if (actionFetcher.data?.success && actionFetcher.data.messageId) {
      setClientRequestId(globalThis.crypto.randomUUID());
      setReplyText("");
      setReplyTemplateInput({});
      setTemplateId("");
      // React Router already revalidates after the mutation.
    }
  }, [actionFetcher.state, actionFetcher.data?.messageId, actionFetcher.data?.success]);
  useEffect(() => {
    const data = newChatFetcher.data;
    if (
      !data?.conversationId ||
      !data.messageId ||
      handledNewChatMessageRef.current === data.messageId
    ) {
      return;
    }
    handledNewChatMessageRef.current = data.messageId;
    const conversationId = data.conversationId;
    void navigate(`/app/inbox?conversation=${encodeURIComponent(conversationId)}`);
    if (data.success) {
      setNewChatOpen(false);
      setNewChatRecipient("");
      setNewChatTemplateId("");
      setNewChatInput({});
      setNewChatRequestId(globalThis.crypto.randomUUID());
    }
  }, [
    navigate,
    newChatFetcher.data,
    revalidator,
  ]);
  useEffect(() => {
    const dialog = newChatDialogRef.current;
    if (!dialog) return;
    if (newChatOpen && !dialog.open) dialog.showModal();
    if (!newChatOpen && dialog.open) dialog.close();
  }, [newChatOpen]);
  useVisibleRefresh(!olderPage && conversationPage===1 && !newChatOpen && actionFetcher.state==="idle" && newChatFetcher.state==="idle" && readFetcher.state==="idle",45000);

  useEffect(()=>{
    if(!activeId || olderPage) return;
    const list=historyRef.current;
    if(list) list.scrollTop=list.scrollHeight;
    nearBottom.current=true;
  },[activeId,olderPage]);
  const latestMessageId=messages[messages.length-1]?.id;
  useEffect(()=>{
    const list=historyRef.current;
    if(list && !olderPage && nearBottom.current)list.scrollTop=list.scrollHeight;
  },[latestMessageId,olderPage]);
  useEffect(()=>{
    if(!activeId || !unread || olderPage || newChatOpen || readFetcher.state!=="idle")return;
    const list=historyRef.current;
    const last=list?.querySelector("article:last-of-type");
    if(!last || !list)return;
    const key=activeId+"-"+version+"-"+unread;
    const submit=()=>{
      if(document.visibilityState!=="visible" || seenVersion.current===key)return;
      const rect=last.getBoundingClientRect();
      const panel=list.getBoundingClientRect();
      if(rect.bottom<=Math.max(0,panel.top) || rect.top>=Math.min(window.innerHeight,panel.bottom))return;
      seenVersion.current=key;
      void readFetcher.submit({intent:"mark-read",conversationId:activeId,version,unread:String(unread)},{method:"post"});
    };
    const observer=new IntersectionObserver(entries=>{if(entries.some(e=>e.isIntersecting))submit();});
    observer.observe(last);
    document.addEventListener("visibilitychange",submit);
    return ()=>{observer.disconnect();document.removeEventListener("visibilitychange",submit);};
  },[activeId,version,unread,olderPage,newChatOpen,readFetcher,messages.length]);

  const selectedTemplate = approvedTemplates.find(
    (templateOption) => templateOption.id === templateId,
  );
  const newChatTemplate = approvedTemplates.find(
    (templateOption) => templateOption.id === newChatTemplateId,
  );
  const isSelectedTestRecipient = Boolean(
    selectedConversation &&
      testRecipientPhone === selectedConversation.phoneNumber,
  );
  const testSendAvailable =
    inboxSendingReady ||
    (testSendingReady &&
      testRecipientHasInbound &&
      isSelectedTestRecipient);
  const isReplyAllowed =
    isInsideCustomerServiceWindow(
      selectedConversation?.lastInboundAt
        ? new Date(selectedConversation.lastInboundAt)
        : null,
    );

  const templateMode = testSendAvailable && mode === "template";
  const previewRequirements = selectedTemplate?.requirements ?? undefined;
  const previewValues = previewRequirements ? inputMap(previewRequirements,replyTemplateInput) : {};
  const modeSwitch = <div className="bc-reply-mode" role="group" aria-label="Message type">
    <button type="button" aria-pressed={mode==="reply"} disabled={actionFetcher.state!=="idle"} onClick={()=>setMode("reply")}>Text reply</button>
    <button type="button" aria-pressed={mode==="template"} disabled={actionFetcher.state!=="idle"} onClick={()=>setMode("template")}>Approved template</button>
  </div>;
  useEffect(()=>{
    if(!templateMode || olderPage)return;
    const list=historyRef.current;
    if(list)list.scrollTop=list.scrollHeight;
  },[templateMode,templateId,olderPage]);

  return (
    <s-page inlineSize="large" heading="WhatsApp Inbox">
      <section className="bc-inbox" aria-labelledby="inbox-heading">
        <header className="bc-inbox-header">
          <div>
            <h1 id="inbox-heading">WhatsApp Inbox</h1>
            <p>{syncDelayed ? "Sync delayed. Showing saved messages." : "Reply and manage customer conversations"}</p>
          </div>
          <button type="button" className="bc-button bc-progress-button" aria-busy={revalidator.state!=="idle"} disabled={revalidator.state!=="idle"} onClick={()=>void revalidator.revalidate()}>{revalidator.state==="idle"?"Refresh":"Refreshing…"}</button>
        </header>

        <div className="bc-inbox-shell">
          <aside className="bc-conversation-list" aria-label="Conversations">
            <div className="bc-conversation-list-heading">
              <h2>Conversations</h2>
              {inboxSendingReady && <button
                className="bc-button bc-button-primary bc-magnetic"
                onPointerMove={magneticMove}
                onPointerLeave={resetMotion}
                type="button"
                onClick={() => setNewChatOpen(true)}
              >
                <span>New chat</span>
              </button>}
            </div>
            {newChatOpen &&
              createPortal(
                <dialog
                  className="bc-new-chat-dialog"
                  ref={newChatDialogRef}
                  aria-labelledby="bc-new-chat-heading"
                  onCancel={() => setNewChatOpen(false)}
                >
                  <header>
                    <div>
                      <h2 id="bc-new-chat-heading">Start New Chat</h2>
                      <p>Send an approved template to begin a WhatsApp conversation.</p>
                    </div>
                    <button
                      className="bc-button"
                      type="button"
                      onClick={() => setNewChatOpen(false)}
                      disabled={newChatFetcher.state !== "idle"}
                    >
                      Close
                    </button>
                  </header>
                  <newChatFetcher.Form method="post" className="bc-new-chat-form">
                    <input type="hidden" name="intent" value="start-new-chat" />
                    <input
                      type="hidden"
                      name="clientRequestId"
                      value={newChatRequestId}
                    />
                    <label htmlFor="bc-new-chat-phone">
                      Recipient phone number (international format)
                    </label>
                    <input
                      id="bc-new-chat-phone"
                      className="bc-input"
                      name="recipientPhone"
                      type="tel"
                      autoComplete="tel"
                      placeholder="91 88266 52902 or +91 88266 52902"
                      value={newChatRecipient}
                      onChange={(event) => setNewChatRecipient(event.target.value)}
                      required
                      pattern="\\+?[0-9 ()-]{7,24}"
                      disabled={newChatFetcher.state !== "idle"}
                    />
                    <label htmlFor="bc-new-chat-template">
                      Approved template and language
                    </label>
                    <select
                      id="bc-new-chat-template"
                      className="bc-input"
                      name="templateId"
                      value={newChatTemplateId}
                      required
                      disabled={newChatFetcher.state !== "idle"}
                      onChange={(event) => {
                        setNewChatTemplateId(event.target.value);
                        setNewChatInput({});
                      }}
                    >
                      <option value="">Choose a synced approved template</option>
                      {approvedTemplates.map((templateOption) => (
                        <option
                          key={templateOption.id}
                          value={templateOption.id}
                          disabled={!templateOption.requirements || Boolean(templateOption.componentError)}
                        >
                          {templateOption.name} · {templateOption.language} · {templateOption.category}
                        </option>
                      ))}
                    </select>
                    {newChatTemplate && (
                      <TemplateInputFields
                        template={newChatTemplate}
                        input={newChatInput}
                        onChange={setNewChatInput}
                        disabled={newChatFetcher.state !== "idle"}
                        idPrefix="new-chat"
                      />
                    )}
                    <label className="bc-marketing-opt-in">
                      <input
                        type="checkbox"
                        name="confirmRecipientOptIn"
                        value="yes"
                        required
                        disabled={newChatFetcher.state !== "idle"}
                      />
                      I confirm this recipient opted in to receive WhatsApp messages from this business. Shopify email consent is not WhatsApp consent.
                    </label>
                    {!inboxSendingReady && (
                      <p className="bc-inbox-notice" role="status">
                        Outbound sending needs the sending switch, matching Shopify shop, and valid Cloud API credentials. Webhook verification is only needed for receiving messages and delivery updates.
                      </p>
                    )}
                    {newChatFetcher.data?.error && (
                      <p className="bc-inbox-error" role="alert">
                        {newChatFetcher.data.error}
                      </p>
                    )}
                    <footer>
                      <button
                        className="bc-button"
                        type="button"
                        onClick={() => setNewChatOpen(false)}
                        disabled={newChatFetcher.state !== "idle"}
                      >
                        Cancel
                      </button>
                      <button
                        className="bc-button bc-button-primary"
                        type="submit"
                        disabled={
                          !newChatRequestId ||
                          !inboxSendingReady ||
                          !newChatTemplate ||
                          !newChatTemplate.requirements ||
                          Boolean(newChatTemplate.requirements.unsupported) ||
                          Boolean(newChatTemplate.componentError) ||
                          normalizeE164Phone(newChatRecipient) === null ||
                          newChatFetcher.state !== "idle"
                        }
                      >
                        {newChatFetcher.state !== "idle" ? "Sending template…" : "Start chat"}
                      </button>
                    </footer>
                  </newChatFetcher.Form>
                </dialog>,
                document.body,
              )}
            <Form key={conversationSearch} method="get" className="bc-inbox-search"><input className="bc-input bc-search-expand" name="q" type="search" defaultValue={conversationSearch} placeholder="Search name or phone" aria-label="Search conversations" style={{minWidth:0,flex:1}}/><button className="bc-button" type="submit">Search</button>{conversationSearch&&<Link className="bc-button" to="/app/inbox">Clear</Link>}</Form>
            <div className="bc-conversation-scroll">
            {conversations.length === 0 ? (
              <p className="bc-empty-state">
                {conversationSearch?"No conversations match your search.":"No conversations yet. Incoming messages will appear here."}
              </p>
            ) : (
              conversations.map((conversation) => (
                <Link
                  key={conversation.id}
                  to={`/app/inbox?conversation=${encodeURIComponent(conversation.id)}&q=${encodeURIComponent(conversationSearch)}&page=${conversationPage}`}
                  className={`bc-conversation${selectedConversation?.id === conversation.id ? " is-selected" : ""}`}
                >
                  <span className="bc-conversation-avatar" aria-hidden="true">{conversation.customerName?.trim().split(/\s+/).slice(0,2).map(part=>part[0]?.toUpperCase()).join("")||"•"}</span>
                  <span className="bc-conversation-copy"><span className="bc-conversation-top">
                    <strong>{conversation.customerName || conversation.phoneNumber}</strong>
                    {conversation.unreadCount > 0 && (
                      <span className="bc-unread-count" aria-label={`${conversation.unreadCount} unread`}>
                        {conversation.unreadCount}
                      </span>
                    )}
                  </span>
                  {conversation.customerName && <span className="bc-conversation-phone">{conversation.phoneNumber}</span>}
                  <span className="bc-conversation-bottom">
                    <time dateTime={conversation.lastMessageAt.toISOString()}>
                      {indiaTime(conversation.lastMessageAt)}
                    </time>
                  </span></span>
                </Link>
              ))
            )}</div>
            {(conversationPage>1||hasMoreConversations)&&<nav className="bc-inbox-pagination" aria-label="Conversation pages">{conversationPage>1&&<Link className="bc-button" to={`/app/inbox?q=${encodeURIComponent(conversationSearch)}&page=${conversationPage-1}`}>Previous</Link>}<span>Page {conversationPage}</span>{hasMoreConversations&&<Link className="bc-button" to={`/app/inbox?q=${encodeURIComponent(conversationSearch)}&page=${conversationPage+1}`}>Next</Link>}</nav>}
          </aside>

          <section className={`bc-message-panel${testSendAvailable ? "" : " bc-read-only"}${templateMode ? " is-template-mode" : ""}`} aria-label="Message history">
            {selectedConversation ? (
              <>
                <header className="bc-message-header">
                  <div>
                    <h2>{selectedConversation.customerName || selectedConversation.phoneNumber}</h2>
                    {selectedConversation.customerName && <p>{selectedConversation.phoneNumber}</p>}
                  </div>
                  {!olderPage && selectedConversation.unreadCount > 0 && (
                    <actionFetcher.Form method="post">
                      <input type="hidden" name="intent" value="mark-read" />
                      <input type="hidden" name="version" value={version} />
                      <input type="hidden" name="unread" value={unread} />
                      <input
                        type="hidden"
                        name="conversationId"
                        value={selectedConversation.id}
                      />
                      <button
                        className="bc-button"
                        type="submit"
                        disabled={actionFetcher.state !== "idle"}
                      >
                        Mark read ({selectedConversation.unreadCount})
                      </button>
                    </actionFetcher.Form>
                  )}
                  {readFetcher.data?.conversationId===activeId && readFetcher.data?.receipt==="unconfirmed" && <span role="status">Read locally. WhatsApp receipt unconfirmed.</span>}
                  <span className="bc-status bc-status-whatsapp">{testSendAvailable ? "WhatsApp" : "Read only"}</span>
                </header>

                <div ref={historyRef} onScroll={e=>{const el=e.currentTarget;nearBottom.current=el.scrollHeight-el.scrollTop-el.clientHeight<48;}} className="bc-message-history" aria-live="polite">
                  <div style={{display:"flex",gap:8,justifyContent:"center"}}>{olderPage && <Link className="bc-button" to={latestHistoryUrl}>Latest messages</Link>}{olderHistoryUrl && <Link className="bc-button" to={olderHistoryUrl}>Earlier messages</Link>}</div>
                  {messages.map((message) => (
                    <article
                      key={message.id}
                      className={`bc-message bc-message-${message.direction.toLowerCase()}`}
                      aria-label={message.direction==="INBOUND"?"Customer message":"Your message"}
                    >
                      {message.type !== "TEXT" && <div className="bc-message-kind">{message.type.toLowerCase()}</div>}
                      <p>{message.text}</p>
                      <footer>
                        <time dateTime={message.createdAt.toISOString()}>
                          {indiaTime(message.createdAt)}
                        </time>
                        {message.direction === "OUTBOUND" && (
                          <span className="bc-delivery-status">{message.status}</span>
                        )}
                      </footer>
                    </article>
                  ))}
                  {messages.length === 0 && (
                    <p className="bc-empty-state">No messages in this conversation yet.</p>
                  )}
                  {templateMode && <div className="bc-inbox-draft-preview" aria-label="Unsent template preview">
                    <div className="bc-inbox-draft-label"><strong>Template preview</strong><span>Not sent</span></div>
                    <MessagePreview variant="conversation" content={previewRequirements && !previewRequirements.unsupported ? previewRequirements : undefined} resolve={key=>previewValues[key]} image={replyTemplateInput.header?.mediaType==="url"?replyTemplateInput.header.value:undefined}/>
                  </div>}
                </div>

                {(actionFetcher.data?.error || actionFetcher.data?.success) && (!actionFetcher.data.conversationId || actionFetcher.data.conversationId===activeId) && <div className="bc-inbox-action-feedback">
                  {actionFetcher.data.error && <p className="bc-inbox-error" role="alert">{actionFetcher.data.error}</p>}
                  {actionFetcher.data.success && <p className="bc-inbox-success" role="status">{actionFetcher.data.success}</p>}
                </div>}

                {testSendAvailable && <actionFetcher.Form method="post" className={`bc-reply-form ${templateMode?"bc-template-editor":"bc-text-composer"}`}>
                  <input type="hidden" name="conversationId" value={selectedConversation.id} />
                  <input type="hidden" name="clientRequestId" value={clientRequestId} />
                  {mode === "reply" ? (
                    <>
                      <input type="hidden" name="intent" value="send-reply" />
                      {inboxSendingOptIn ? (
                        <input type="hidden" name="testRecipientPhone" value={selectedConversation.phoneNumber} />
                      ) : (
                        <>
                          <label htmlFor="inbox-test-recipient">Configured test recipient</label>
                          <input
                            id="inbox-test-recipient"
                            name="testRecipientPhone"
                            type="tel"
                            autoComplete="tel"
                            value={testRecipientInput}
                            onChange={(event) => setTestRecipientInput(event.target.value)}
                            placeholder="+15551234567"
                            required
                            disabled={actionFetcher.state !== "idle"}
                          />
                          <p className="bc-inbox-hint">
                            Test-only sending must match the configured single-recipient allow-list. Normal Inbox sending uses the conversation number only when explicitly enabled.
                          </p>
                        </>
                      )}
                      {!isReplyAllowed && (
                        <p className="bc-inbox-notice">
                          The 24-hour customer-service window has closed. Use an approved template.
                        </p>
                      )}
                      <div className="bc-reply-line">
                      <label htmlFor="inbox-reply" className="bc-visually-hidden">Reply</label>
                      <textarea
                        id="inbox-reply"
                        name="text"
                        rows={1}
                        maxLength={4096}
                        placeholder="Write a reply…"
                        value={replyText}
                        onChange={(event) => setReplyText(event.target.value)}
                        required
                        disabled={
                          !testSendAvailable ||
                          !isReplyAllowed ||
                          !clientRequestId ||
                          actionFetcher.state !== "idle"
                        }
                      />
                      <button
                        className="bc-button bc-button-primary bc-progress-button"
                        aria-busy={actionFetcher.state !== "idle"}
                        type="submit"
                        disabled={
                          !testSendAvailable ||
                          !isReplyAllowed ||
                          !replyText.trim() ||
                          !clientRequestId ||
                          actionFetcher.state !== "idle"
                        }
                      >
                        {actionFetcher.state !== "idle" ? "Sending…" : "Send reply"}
                      </button>
                      {modeSwitch}
                      </div>
                    </>
                  ) : (
                    <>
                      {modeSwitch}
                      <input type="hidden" name="intent" value="send-template" />
                      <div className="bc-template-editor-scroll">
                      {inboxSendingOptIn ? (
                        <input type="hidden" name="testRecipientPhone" value={selectedConversation.phoneNumber} />
                      ) : (
                        <>
                          <label htmlFor="inbox-template-recipient">Configured test recipient</label>
                          <input
                            id="inbox-template-recipient"
                            name="testRecipientPhone"
                            type="tel"
                            autoComplete="tel"
                            value={testRecipientInput}
                            onChange={(event) => setTestRecipientInput(event.target.value)}
                            placeholder="+15551234567"
                            required
                            disabled={actionFetcher.state !== "idle"}
                          />
                        </>
                      )}
                      <label htmlFor="inbox-template">Approved template</label>
                      <select
                        id="inbox-template"
                        className="bc-input"
                        name="templateId"
                        value={templateId}
                        onChange={(event) => {
                          setTemplateId(event.target.value);
                          setReplyTemplateInput({});
                        }}
                        required
                        disabled={actionFetcher.state !== "idle"}
                      >
                        <option value="">Choose a synced template</option>
                        {approvedTemplates.map((approvedTemplate) => (
                          <option key={approvedTemplate.id} value={approvedTemplate.id}>
                            {approvedTemplate.name} · {approvedTemplate.language}
                          </option>
                        ))}
                      </select>
                      {selectedTemplate && (
                        <TemplateInputFields
                          template={selectedTemplate}
                          input={replyTemplateInput}
                          onChange={setReplyTemplateInput}
                          disabled={actionFetcher.state !== "idle"}
                          idPrefix="reply-template"
                          showPreview={false}
                        />
                      )}
                      {selectedTemplate && (
                        <p className="bc-inbox-hint">
                          {selectedTemplate.name} · {selectedTemplate.language} · {selectedTemplate.bodyParameterCount === null ? "Template placeholders need review" : `${selectedTemplate.bodyParameterCount} body parameter${selectedTemplate.bodyParameterCount === 1 ? "" : "s"} required`}
                        </p>
                      )}
                      </div>
                      <div className="bc-template-editor-footer">
                      <label className="bc-marketing-opt-in">
                            <input
                              type="checkbox"
                              name="confirmRecipientOptIn"
                              value="yes"
                              required
                              disabled={actionFetcher.state !== "idle"}
                            />
                            I confirm this recipient explicitly opted in to receive WhatsApp messages from this business. Shopify email consent is not WhatsApp consent.
                      </label>
                      <button
                        className="bc-button bc-button-primary bc-progress-button"
                        aria-busy={actionFetcher.state !== "idle"}
                        type="submit"
                        disabled={
                          !templateId ||
                          approvedTemplates.length === 0 ||
                          !testSendAvailable ||
                          !selectedTemplate?.requirements ||
                          Boolean(selectedTemplate.requirements.unsupported) ||
                          Boolean(selectedTemplate.componentError) ||
                          selectedTemplate?.bodyParameterCount === null ||
                          !clientRequestId ||
                          actionFetcher.state !== "idle"
                        }
                      >
                        {actionFetcher.state !== "idle" ? "Sending…" : "Send template"}
                      </button>
                      </div>
                    </>
                  )}
                </actionFetcher.Form>}
              </>
            ) : (
              <div className="bc-inbox-empty">
                <h2>Select a conversation</h2>
                <p>Choose a chat to view its messages and delivery status.</p>
              </div>
            )}
          </section>
        </div>
      </section>
    </s-page>
  );
}
