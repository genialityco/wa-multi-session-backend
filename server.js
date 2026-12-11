import express from "express";
import cors from "cors";
import dotenv from "dotenv";
import { createServer } from "http";
import { Server } from "socket.io";
import { connectMongo } from "./db/mongo.js";
import {
  clients,
  getOrCreateClient,
  getClient,
  logoutClient,
  MessageMedia, // 👈 IMPORTANTE
} from "./sessions/sessionManager.js";
import {
  sendTextMessage,
  sendTemplateWithParams,
  sendTemplateWithButtons,
  sendTemplateComponents,
  sendInteractiveMessage,
  listTemplates,
  createTemplate,
  getTemplateAnalytics,
  getMessageAnalytics,
  createGroup,
  uploadMedia
} from "./services/whatsappApi.js";
import {
  tryEmailFallback,
  registerFallbackForMessage,
  triggerFallbackFromWebhook
} from "./services/emailFallback.js";
import { processIncomingMessage } from "./services/webhookHandler.js";
import { belongsToSecondaryNumber, forwardToSecondaryWebhook } from "./services/webhookRouter.js";
import { processButtonReply, buildSurveyPayload, forwardMessageStatus, offerTextToMeetings } from "./services/surveyHandler.js";
import { forwardInboundText, forwardInboundStatus, isJsonPayload } from "./services/inboundForwarder.js";
import { sendMeetingInvite } from "./services/calendarInvite.js";

dotenv.config();
const app = express();
app.use(cors());
app.use(express.json());

const httpServer = createServer(app);
const io = new Server(httpServer, {
  cors: { origin: "*" },
});

// Mongo
connectMongo()
  .then(() => console.log("✅ MongoDB conectado"))
  .catch(console.error);

// API: Crear sesión (o reutilizar si existe)
app.post("/api/session", (req, res) => {
  const { clientId } = req.body;
  if (!clientId) return res.status(400).json({ error: "Falta clientId" });
  getOrCreateClient({ clientId, io }).catch(err => console.error("Error background creation:", err));
  res.json({ status: "pending", clientId });
});

app.get("/webhook", (req, res) => {
  const mode = req.query['hub.mode'];
  const token = req.query['hub.verify_token'];
  const challenge = req.query['hub.challenge'];

  const VERIFY_TOKEN = process.env.WEBHOOK_VERIFY_TOKEN || 'mi_token_secreto';

  if (mode === 'subscribe' && token === VERIFY_TOKEN) {
    console.log('✅ Webhook verificado');
    res.status(200).send(challenge);
  } else {
    res.sendStatus(403);
  }
});

app.post("/webhook", async (req, res) => {
  // Se confirma a Meta de inmediato y se procesa después: si la respuesta
  // tarda (reenvíos a GenCampus, encuestas) o falla, Meta reintenta el mismo
  // mensaje y el chatbot lo contestaría otra vez
  res.sendStatus(200);
  try {
    const body = req.body;

    if (body.object === 'whatsapp_business_account') {
      for (const entry of body.entry) {
        for (const change of entry.changes) {
          if (change.field !== 'messages') continue;

          // Ambos números comparten la misma cuenta de WhatsApp Business, por lo que
          // Meta llama a esta misma URL para los dos. Si el evento pertenece al número
          // secundario, se reenvía a su propio backend en vez de procesarlo aquí.
          const phoneNumberId = change.value?.metadata?.phone_number_id;
          if (belongsToSecondaryNumber(phoneNumberId)) {
            await forwardToSecondaryWebhook(entry, change);
            continue;
          }

          const messages = change.value.messages;
          const statuses = change.value.statuses;

          if (messages) {
            for (const message of messages) {
              if (message.type === 'text') {
                // Encuesta por empresa de meetings-app respondida por chat ("5 20000"):
                // si la reconoce, se contesta aquí y no sigue a GenCampus
                const survey = await offerTextToMeetings({
                  from: message.from,
                  text: message.text?.body,
                  wamid: message.id,
                  timestamp: message.timestamp
                });
                if (survey.handled) {
                  if (survey.reply) {
                    await sendTextMessage(message.from, survey.reply).catch((err) =>
                      console.error('Error respondiendo la encuesta por empresa:', err.message)
                    );
                  }
                  continue;
                }
                // Evaluaciones de conocimientos de GenCampus (el backend decide si le corresponde)
                await forwardInboundText({
                  from: message.from,
                  text: message.text?.body,
                  wamid: message.id,
                  timestamp: message.timestamp
                });
                await processIncomingMessage({
                  from: message.from,
                  text: message.text,
                  timestamp: message.timestamp
                });
              } else if (message.type === 'button') {
                const payload = message.button?.payload;
                if (isJsonPayload(payload)) {
                  // Respuesta a un botón quick reply de plantilla (campañas y encuesta de valor de negocio)
                  await processButtonReply({
                    from: message.from,
                    payload,
                    buttonText: message.button?.text,
                    wamid: message.id,
                    timestamp: message.timestamp
                  });
                } else {
                  // Quick reply sin payload JSON (ej. "Empezar" del simulacro de GenCampus)
                  await forwardInboundText({
                    from: message.from,
                    text: message.button?.text,
                    replyId: payload,
                    wamid: message.id,
                    timestamp: message.timestamp
                  });
                }
              } else if (message.type === 'interactive') {
                // Respuesta a botones/listas enviados con /api/send-interactive (GenCampus)
                const reply = message.interactive?.button_reply || message.interactive?.list_reply;
                if (reply) {
                  await forwardInboundText({
                    from: message.from,
                    text: reply.title,
                    replyId: reply.id,
                    wamid: message.id,
                    timestamp: message.timestamp
                  });
                }
              }
            }
          }

          if (statuses) {
            for (const status of statuses) {
              const errInfo = status.errors?.length ? ` errors=${JSON.stringify(status.errors)}` : '';
              console.log(`📬 [Webhook Status] ${status.status} → ${status.recipient_id} (ID: ${status.id})${errInfo}`);
              // Tracking de entregas en meetings-app y GenCampus; sin await para no
              // demorar la respuesta a Meta
              forwardMessageStatus(status);
              forwardInboundStatus(status);
              if (status.status === 'failed') {
                console.log(`⚠️ Webhook reporta fallo de entrega en Meta. ID: ${status.id}`);
                await triggerFallbackFromWebhook(status.id);
              }
            }
          }
        }
      }
    }
  } catch (error) {
    // Ya se respondió 200: un reintento de Meta no arreglaría el error
    console.error('Error procesando webhook:', error);
  }
});

// API: Enviar mensaje (texto y/o imagen)
app.post("/api/send", async (req, res) => {
  const { clientId, phone, message, image } = req.body;
  // phone y clientId deben existir, y debe haber mensaje o imagen
  if (!clientId || !phone || (!message && !image)) {
    return res
      .status(400)
      .json({ error: "Faltan datos: mínimo mensaje o imagen" });
  }
  const client = getClient(clientId);
  if (!client) return res.status(404).json({ error: "Sesión no encontrada" });

  try {
    // Siempre convierte phone a string y quita espacios
    const phoneStr = String(phone).replace(/\s/g, "");
    const chatId = phoneStr.endsWith("@c.us") ? phoneStr : `${phoneStr}@c.us`;

    if (image) {
      let media;
      if (image.startsWith("http")) {
        // URL de imagen
        media = await MessageMedia.fromUrl(image);
      } else if (image.startsWith("data:")) {
        // DataURL base64 (data:image/png;base64,....)
        const matches = image.match(/^data:(.+);base64,(.+)$/);
        if (!matches) throw new Error("Imagen base64 inválida");
        media = new MessageMedia(matches[1], matches[2]);
      } else {
        // Base64 simple, asume PNG
        media = new MessageMedia("image/png", image);
      }
      const sendResult = await client.sendMessage(chatId, media, {
        caption: message || undefined,
      });
      res.json({ status: "sent", id: sendResult.id._serialized });
    } else {
      // Solo texto
      const sendResult = await client.sendMessage(chatId, message);
      res.json({ status: "sent", id: sendResult.id._serialized });
    }
  } catch (err) {
    const fallbackSent = await tryEmailFallback(req.body);
    res.status(500).json({ error: err.message, fallbackEmailSent: fallbackSent });
  }
});

// Errores de Meta que indican que una plantilla no está disponible o no calza con
// los parámetros (no existe / no aprobada 132001, cantidad o formato de parámetros
// 132000/132012, pausada 132015, deshabilitada 132016). Con las plantillas _v2 se
// reintenta con la versión anterior para que el mensaje siempre salga.
const TEMPLATE_UNAVAILABLE_CODES = new Set([132000, 132001, 132005, 132007, 132012, 132015, 132016]);

function isTemplateUnavailable(error) {
  return TEMPLATE_UNAVAILABLE_CODES.has(Number(error?.response?.data?.error?.code));
}

/**
 * Envía con la plantilla nueva (sendV2) y, si Meta la rechaza por no estar
 * disponible, con la anterior (sendV1). Sin sendV2 envía directo la anterior.
 * Devuelve { result, template: "v2" | "v1" }.
 */
async function sendWithV2Fallback(label, sendV2, sendV1) {
  if (sendV2) {
    try {
      return { result: await sendV2(), template: "v2" };
    } catch (error) {
      if (!isTemplateUnavailable(error)) throw error;
      const e = error.response.data.error;
      console.warn(`[${label}] plantilla _v2 no disponible (${e.code}: ${e.message}); se envía la anterior`);
    }
  }
  return { result: await sendV1(), template: "v1" };
}

// Meta rechaza parámetros de texto vacíos
const textParam = (value, fallback = "-") => ({ type: "text", text: String(value ?? "").trim() || fallback });

app.post("/api/send-meeting-request", async (req, res) => {
  const {
    to,
    eventName = "",
    requesterName = "",
    requesterCompany = "",
    requesterPosition = "",
    requesterEmail = "",
    requesterPhone = "",
    message = "",
    acceptUrl,          // ← URL completa o solo el sufijo dinámico?
    cancelUrl           // ← URL completa o solo el sufijo dinámico?
  } = req.body;

  // Validación básica mejorada
  const required = [to, eventName, requesterName, requesterCompany,
                    requesterPosition, requesterEmail, requesterPhone, message,
                    acceptUrl, cancelUrl];

  if (required.some(val => !val)) {
    return res.status(400).json({
      error: "Faltan datos requeridos",
      example: "Todos los campos son obligatorios"
    });
  }

  try {
    const cleanPhone = String(to)
      .replace(/[^0-9]/g, '')     // solo dígitos
      .replace(/^0+/, '');        // quita ceros iniciales si existen

    if (cleanPhone.length < 10 || cleanPhone.length > 15) {
      return res.status(400).json({ error: "Número de teléfono inválido" });
    }

    // 1. Parámetros del BODY (en orden exacto del template)
    const bodyParams = [
      { type: "text", text: String(eventName).trim() },           // {{1}}
      { type: "text", text: String(requesterName).trim() },       // {{2}}
      { type: "text", text: String(requesterCompany).trim() },    // {{3}}
      { type: "text", text: String(requesterPosition).trim() },   // {{4}}
      { type: "text", text: String(requesterEmail).trim() },      // {{5}}
      { type: "text", text: String(requesterPhone).trim() },      // {{6}}
      { type: "text", text: String(message).trim() }              // {{7}}
    ];

    console.log("Body parameters:", bodyParams.map(p => p.text));

    // 2. Parámetros para BOTONES URL DINÁMICOS
    // IMPORTANTE: Aquí envías SOLO EL SUFIJO dinámico, NO la URL completa
    // Ejemplo: si el botón aprobado es https://ej.com/accept/{{1}} → envía "xyz123"
    // Decide cómo extraer el sufijo (puedes cambiar esta lógica)
 
    const buttonParams = [
      // Botón 0 - Aceptar
      {
        type: "button",
        sub_type: "URL",           // o "URL" según la versión de API (prueba ambas)
        index: "0",
        parameters: [
          { type: "text", text: acceptUrl.trim() }
        ]
      },
      // Botón 1 - Cancelar
      {
        type: "button",
        sub_type: "URL",
        index: "1",
        parameters: [
          { type: "text", text: cancelUrl.trim() }
        ]
      }
    ];

    console.log("Button components:", buttonParams);

    // 3. Construye el payload completo (ejemplo para Cloud API)
    const payload = {
      messaging_product: "whatsapp",
      to: cleanPhone,
      type: "template",
      template: {
        name: "solicitud_reunion",
        language: { code: "es" },
        components: [
          {
            type: "body",
            parameters: bodyParams
          },
         ...buttonParams
        ]
      }
    };

 

    // solicitud_reunion_v2 (si llega platformUrl): sin cargo y con el link de acceso
    // a la plataforma. Cuerpo: {{1}} evento, {{2}} nombre, {{3}} empresa, {{4}} correo,
    // {{5}} teléfono, {{6}} mensaje, {{7}} link; mismos botones Aceptar/Rechazar.
    const platformUrl = String(req.body.platformUrl || "").trim();
    const payloadV2 = platformUrl
      ? {
          ...payload,
          template: {
            name: "solicitud_reunion_v2",
            language: { code: "es" },
            components: [
              {
                type: "body",
                parameters: [eventName, requesterName, requesterCompany, requesterEmail, requesterPhone, message, platformUrl].map((v) => textParam(v)),
              },
              ...buttonParams,
            ],
          },
        }
      : null;

    const { result, template } = await sendWithV2Fallback(
      "send-meeting-request",
      payloadV2 && (() => sendTemplateWithButtons(payloadV2)),
      () => sendTemplateWithButtons(payload)
    );

    const msgId = result?.messages?.[0]?.id;
    if (msgId) registerFallbackForMessage(msgId, req.body);

    res.json({
      status: "sent",
      phone: cleanPhone,
      messageId: msgId,
      template,
      result
    });

  } catch (error) {
    console.error("Error enviando template:", error?.response?.data || error);

    const fallbackSent = await tryEmailFallback(req.body);

    const errData = error?.response?.data || {};
    res.status(500).json({ 
      error: "Error al enviar el mensaje",
      code: errData.error?.code,
      details: errData.error?.message || error.message,
      fullError: errData,
      fallbackEmailSent: fallbackSent
    });
  }
});

app.post("/api/send-meeting-confirmation", async (req, res) => {
  const {
    to,
    eventName,
    acceptedBy,
    meetingWith,
    company,
    schedule,
    table
  } = req.body;

  if (!to || !eventName || !acceptedBy || !meetingWith ||
      !company || !schedule || !table) {
    return res.status(400).json({
      error: "Faltan datos requeridos",
      required: [
        "to", "eventName", "acceptedBy", "meetingWith",
        "company", "schedule", "table"
      ]
    });
  }

  try {
    // Limpiar número de teléfono
    const cleanPhone = String(to).replace(/[^0-9]/g, '').replace(/^0+/, '');
    
    if (cleanPhone.length < 10 || cleanPhone.length > 15) {
      return res.status(400).json({ error: "Número de teléfono inválido" });
    }

    // Parámetros del template en orden
    const bodyParameters = [
      eventName,    // {{1}}
      acceptedBy,   // {{2}}
      meetingWith,  // {{3}}
      company,      // {{4}}
      schedule,     // {{5}}
      table         // {{6}}
    ];

    // confirmacion_reunion_v2 (si llega agendaUrl): agrega teléfono y correo de la
    // contraparte y un botón URL "Ver mi agenda". Cuerpo: {{1}} evento, {{2}} quién
    // aceptó, {{3}} con quién, {{4}} empresa, {{5}} teléfono, {{6}} correo,
    // {{7}} horario, {{8}} mesa. agendaUrl = solo el sufijo del botón
    // (https://gen-meetings.netlify.app/{{1}}), p. ej. "acceso/<eventId>/<uid>".
    const agendaUrl = String(req.body.agendaUrl || "").trim().replace(/^\/+/, "");
    const sendV2 = agendaUrl
      ? () =>
          sendTemplateWithButtons({
            messaging_product: "whatsapp",
            recipient_type: "individual",
            to: cleanPhone,
            type: "template",
            template: {
              name: "confirmacion_reunion_v2",
              language: { code: "es" },
              components: [
                {
                  type: "body",
                  parameters: [
                    textParam(eventName),
                    textParam(acceptedBy),
                    textParam(meetingWith),
                    textParam(company),
                    textParam(req.body.counterpartPhone, "No registrado"),
                    textParam(req.body.counterpartEmail, "No registrado"),
                    textParam(schedule),
                    textParam(table),
                  ],
                },
                { type: "button", sub_type: "url", index: "0", parameters: [{ type: "text", text: agendaUrl }] },
              ],
            },
          })
      : null;

    const { result, template } = await sendWithV2Fallback("send-meeting-confirmation", sendV2, () =>
      sendTemplateWithParams(cleanPhone, 'confirmacion_reunion', bodyParameters, 'es')
    );

    const msgId = result?.messages?.[0]?.id;
    if (msgId) registerFallbackForMessage(msgId, req.body);

    res.json({
      status: 'sent',
      phone: cleanPhone,
      messageId: msgId,
      template,
      result
    });
  } catch (error) {
    console.error("Error enviando confirmación:", error?.response?.data || error);
    
    const fallbackSent = await tryEmailFallback(req.body);

    const errData = error?.response?.data || {};
    res.status(500).json({ 
      error: "Error al enviar la confirmación",
      code: errData.error?.code,
      details: errData.error?.message || error.message,
      fullError: errData,
      fallbackEmailSent: fallbackSent
    });
  }
});

app.post("/api/send-meeting-cancelled", async (req, res) => {
  const {
    to,
    eventName,
    meetingWith,
    company,
    day,
    schedule,
    table
  } = req.body;

  if (!to || !eventName || !meetingWith ||
      !company || !day || !schedule || !table) {
    return res.status(400).json({
      error: "Faltan datos requeridos",
      required: [
        "to", "eventName", "meetingWith",
        "company", "day", "schedule", "table"
      ]
    });
  }

  try {
    // Limpiar número de teléfono
    const cleanPhone = String(to).replace(/[^0-9]/g, '').replace(/^0+/, '');
    
    if (cleanPhone.length < 10 || cleanPhone.length > 15) {
      return res.status(400).json({ error: "Número de teléfono inválido" });
    }

    // Parámetros del template en orden
    const bodyParameters = [
      eventName,    // {{1}}
      meetingWith,  // {{2}}
      company,      // {{3}}
      day,          // {{4}}
      schedule,     // {{5}}
      table         // {{6}}
    ];

    // Enviar template sin botones
    const result = await sendTemplateWithParams(
      cleanPhone,
      'reunion_cancelada',  // Nombre del template
      bodyParameters,
      'es'
    );

    const msgId = result?.messages?.[0]?.id;
    if (msgId) registerFallbackForMessage(msgId, req.body);

    res.json({
      status: 'sent',
      phone: cleanPhone,
      messageId: msgId,
      result
    });
  } catch (error) {
    console.error("Error enviando cancelación:", error?.response?.data || error);
    
    const fallbackSent = await tryEmailFallback(req.body);

    const errData = error?.response?.data || {};
    res.status(500).json({ 
      error: "Error al enviar la cancelación",
      code: errData.error?.code,
      details: errData.error?.message || error.message,
      fullError: errData,
      fallbackEmailSent: fallbackSent
    });
  }
});

app.post("/api/send-meeting-rejection", async (req, res) => {
  const {
    to,
    eventName,
    rejectedByName,
    rejectedByCompany
  } = req.body;

  if (!to || !eventName || !rejectedByName || !rejectedByCompany) {
    return res.status(400).json({
      error: "Faltan datos requeridos",
      required: [
        "to", "eventName", "rejectedByName", "rejectedByCompany"
      ]
    });
  }

  try {
    // Limpiar número de teléfono
    const cleanPhone = String(to).replace(/[^0-9]/g, '').replace(/^0+/, '');
    
    if (cleanPhone.length < 10 || cleanPhone.length > 15) {
      return res.status(400).json({ error: "Número de teléfono inválido" });
    }

    // Parámetros del template en orden
    const bodyParameters = [
      eventName,          // {{1}}
      rejectedByName,     // {{2}}
      rejectedByCompany   // {{3}}
    ];

    // Enviar template sin botones
    const result = await sendTemplateWithParams(
      cleanPhone,
      'rechazo_solicitud',  // Nombre del template
      bodyParameters,
      'es'
    );

    const msgId = result?.messages?.[0]?.id;
    if (msgId) registerFallbackForMessage(msgId, req.body);

    res.json({
      status: 'sent',
      phone: cleanPhone,
      messageId: msgId,
      result
    });
  } catch (error) {
    console.error("Error enviando rechazo:", error?.response?.data || error);
    
    const fallbackSent = await tryEmailFallback(req.body);

    const errData = error?.response?.data || {};
    res.status(500).json({ 
      error: "Error al enviar el rechazo",
      code: errData.error?.code,
      details: errData.error?.message || error.message,
      fullError: errData,
      fallbackEmailSent: fallbackSent
    });
  }
});

app.post("/api/send-welcome", async (req, res) => {
  const { to, userName, eventName, badgeUrl, headerImageUrl, date = "Por definir", time = "Por definir", sendEmail } = req.body;

  if (!to || !userName || !eventName || !badgeUrl || !headerImageUrl) {
    return res.status(400).json({
      error: "Faltan datos requeridos",
      required: ["to", "userName", "eventName", "badgeUrl", "headerImageUrl"]
    });
  }

  try {
    const cleanPhone = String(to).replace(/[^0-9]/g, "").replace(/^0+/, "");
    if (cleanPhone.length < 10 || cleanPhone.length > 15) {
      return res.status(400).json({ error: "Número de teléfono inválido" });
    }

    const mediaId = await uploadMedia(headerImageUrl);

    const headerParams = {
      type: "header",
      parameters: [
        {
          type: "image",
          image: {
            id: mediaId
          }
        }
      ]
    };

    const bodyParams = [
      { type: "text", text: String(userName).trim() },
      { type: "text", text: String(eventName).trim() },
      { type: "text", text: String(date).trim() },
      { type: "text", text: String(time).trim() }
    ];

    const buttonParams = [
      {
        type: "button",
        sub_type: "URL",
        index: "0",
        parameters: [
          { type: "text", text: String(badgeUrl).trim() }
        ]
      }
    ];

    const payload = {
      messaging_product: "whatsapp",
      to: cleanPhone,
      type: "template",
      template: {
        name: "bienvenida_magnetic",
        language: { code: "es" },
        components: [
          headerParams,
          {
            type: "body",
            parameters: bodyParams
          },
          ...buttonParams
        ]
      }
    };

    const result = await sendTemplateWithButtons(payload);

    const msgId = result?.messages?.[0]?.id;
    let emailSent = false;
    
    if (sendEmail) {
      emailSent = await tryEmailFallback(req.body);
    } else if (msgId) {
      registerFallbackForMessage(msgId, req.body);
    }

    res.json({
      status: "sent",
      phone: cleanPhone,
      messageId: msgId,
      result,
      emailSent
    });
  } catch (error) {
    console.error("Error enviando bienvenida:", error?.response?.data || error);
    
    const fallbackSent = await tryEmailFallback(req.body);

    const errData = error?.response?.data || {};
    res.status(500).json({
      error: "Error al enviar la bienvenida",
      code: errData.error?.code,
      details: errData.error?.message || error.message,
      fullError: errData,
      fallbackEmailSent: fallbackSent
    });
  }
});

app.post("/api/send-projection-notification", async (req, res) => {
  const { to, experienceName, userName } = req.body;

  if (!to || !experienceName || !userName) {
    return res.status(400).json({
      error: "Faltan datos requeridos",
      required: ["to", "experienceName", "userName"]
    });
  }

  try {
    const cleanPhone = String(to).replace(/[^0-9]/g, "").replace(/^0+/, "");
    if (cleanPhone.length < 10 || cleanPhone.length > 15) {
      return res.status(400).json({ error: "Número de teléfono inválido" });
    }

    const payload = {
      messaging_product: "whatsapp",
      to: cleanPhone,
      type: "template",
      template: {
        name: "notificacion_proyeccion_comuna13",
        language: { code: "es" },
        components: [
          {
            type: "header",
            parameters: [
              { type: "text", text: String(experienceName).trim().substring(0, 60) }
            ]
          },
          {
            type: "body",
            parameters: [
              { type: "text", text: String(userName).trim() }
            ]
          }
        ]
      }
    };

    const result = await sendTemplateWithButtons(payload);

    const msgId = result?.messages?.[0]?.id;
    if (msgId) registerFallbackForMessage(msgId, req.body);

    res.json({
      status: "sent",
      phone: cleanPhone,
      messageId: msgId,
      result
    });
  } catch (error) {
    console.error("Error enviando notificación de proyección:", error?.response?.data || error);
    
    const fallbackSent = await tryEmailFallback(req.body);

    const errData = error?.response?.data || {};
    res.status(500).json({
      error: "Error al enviar la notificación de proyección",
      code: errData.error?.code,
      details: errData.error?.message || error.message,
      fullError: errData,
      fallbackEmailSent: fallbackSent
    });
  }
});

app.post("/api/send-image-result", async (req, res) => {
  const { to, imageUrl, userName, experienceName, organizationName } = req.body;

  if (!to || !imageUrl || !userName || !experienceName || !organizationName) {
    return res.status(400).json({
      error: "Faltan datos requeridos",
      required: ["to", "imageUrl", "userName", "experienceName", "organizationName"]
    });
  }

  try {
    const cleanPhone = String(to).replace(/[^0-9]/g, "").replace(/^0+/, "");
    if (cleanPhone.length < 10 || cleanPhone.length > 15) {
      return res.status(400).json({ error: "Número de teléfono inválido" });
    }

    const mediaId = await uploadMedia(imageUrl);

    const payload = {
      messaging_product: "whatsapp",
      to: cleanPhone,
      type: "template",
      template: {
        name: "notificacion_resultado_imagen",
        language: { code: "es" },
        components: [
          {
            type: "header",
            parameters: [
              {
                type: "image",
                image: {
                  id: mediaId
                }
              }
            ]
          },
          {
            type: "body",
            parameters: [
              { type: "text", text: String(userName).trim() },
              { type: "text", text: String(experienceName).trim() },
              { type: "text", text: String(organizationName).trim() }
            ]
          }
        ]
      }
    };

    const result = await sendTemplateWithButtons(payload);

    const msgId = result?.messages?.[0]?.id;
    if (msgId) registerFallbackForMessage(msgId, req.body);

    res.json({
      status: "sent",
      phone: cleanPhone,
      messageId: msgId,
      result
    });
  } catch (error) {
    console.error("Error enviando resultado de imagen:", error?.response?.data || error);
    
    const fallbackSent = await tryEmailFallback(req.body);

    const errData = error?.response?.data || {};
    res.status(500).json({
      error: "Error al enviar el resultado de imagen",
      code: errData.error?.code,
      details: errData.error?.message || error.message,
      fullError: errData,
      fallbackEmailSent: fallbackSent
    });
  }
});

// API: enviar la encuesta de valor de negocio (plantilla utility con 5 botones quick reply).
// El eventId se incrusta en el payload de cada botón y vuelve por el webhook principal.
// body: { to, name?, eventId }
//
// Orden de botones en la plantilla encuesta_valor_negiocio2:
//   0 -> "menos de 100 millones"            -> menos_100M
//   1 -> "entre 100 y 500 millones"         -> 100M_500M
//   2 -> "entre 500 y 1000 millones"        -> 500M_1000M
//   3 -> "entre 1000 y 5000 millones"       -> 1000M_5000M
//   4 -> "más de 5000 millones"             -> mas_5000M
app.post("/api/send-encuesta-valor-negocio", async (req, res) => {
  const { to, name = "", eventId } = req.body;

  if (!to || !eventId) {
    return res.status(400).json({
      error: "Faltan datos requeridos",
      required: ["to", "eventId"]
    });
  }

  try {
    const cleanPhone = String(to).replace(/[^0-9]/g, "").replace(/^0+/, "");
    if (cleanPhone.length < 10 || cleanPhone.length > 15) {
      return res.status(400).json({ error: "Número de teléfono inválido" });
    }

    const payload = {
      messaging_product: "whatsapp",
      to: cleanPhone,
      type: "template",
      template: {
        name: "encuesta_valor_negiocio2",
        language: { code: "es" },
        components: [
          {
            type: "body",
            parameters: [
              { type: "text", text: String(name).trim() || "Hola" }
            ]
          },
          {
            type: "button",
            sub_type: "quick_reply",
            index: "0",
            parameters: [
              { type: "payload", payload: buildSurveyPayload("menos_100M", eventId) }
            ]
          },
          {
            type: "button",
            sub_type: "quick_reply",
            index: "1",
            parameters: [
              { type: "payload", payload: buildSurveyPayload("100M_500M", eventId) }
            ]
          },
          {
            type: "button",
            sub_type: "quick_reply",
            index: "2",
            parameters: [
              { type: "payload", payload: buildSurveyPayload("500M_1000M", eventId) }
            ]
          },
          {
            type: "button",
            sub_type: "quick_reply",
            index: "3",
            parameters: [
              { type: "payload", payload: buildSurveyPayload("1000M_5000M", eventId) }
            ]
          },
          {
            type: "button",
            sub_type: "quick_reply",
            index: "4",
            parameters: [
              { type: "payload", payload: buildSurveyPayload("mas_5000M", eventId) }
            ]
          }
        ]
      }
    };

    const result = await sendTemplateWithButtons(payload);

    const msgId = result?.messages?.[0]?.id;
    if (msgId) registerFallbackForMessage(msgId, req.body);

    res.json({
      status: "sent",
      phone: cleanPhone,
      eventId,
      messageId: msgId,
      result
    });
  } catch (error) {
    console.error("Error enviando encuesta de valor de negocio:", error?.response?.data || error);

    const fallbackSent = await tryEmailFallback(req.body);

    const errData = error?.response?.data || {};
    res.status(500).json({
      error: "Error al enviar la encuesta de valor de negocio",
      code: errData.error?.code,
      details: errData.error?.message || error.message,
      fullError: errData,
      fallbackEmailSent: fallbackSent
    });
  }
});

// API genérica: enviar cualquier plantilla aprobada, sin endpoint dedicado por plantilla.
// `parameters` llena el body ({{1}}, {{2}}, ... en orden). `buttonUrl` es opcional: si se
// envía, se agrega un botón de tipo URL con ese valor como parámetro dinámico (por defecto
// en el índice 0 — el último botón de la plantilla salvo que pases buttonIndex).
app.post("/api/send-template", async (req, res) => {
  const { to, templateName, parameters = [], languageCode = 'es', buttonUrl, buttonIndex = '0' } = req.body;

  if (!to || !templateName) {
    return res.status(400).json({
      error: "Faltan datos: to, templateName"
    });
  }

  try {
    const cleanPhone = String(to).replace(/[^0-9]/g, '').replace(/^0+/, '');
    if (cleanPhone.length < 10 || cleanPhone.length > 15) {
      return res.status(400).json({ error: "Número de teléfono inválido" });
    }

    let result;

    if (buttonUrl) {
      // Necesitamos armar el payload completo para incluir el componente de botón.
      const components = [];

      if (parameters.length > 0) {
        components.push({
          type: "body",
          parameters: parameters.map(param => ({ type: "text", text: String(param) }))
        });
      }

      components.push({
        type: "button",
        sub_type: "URL",
        index: String(buttonIndex),
        parameters: [{ type: "text", text: String(buttonUrl).trim() }]
      });

      result = await sendTemplateWithButtons({
        messaging_product: "whatsapp",
        to: cleanPhone,
        type: "template",
        template: { name: templateName, language: { code: languageCode }, components }
      });
    } else {
      result = await sendTemplateWithParams(cleanPhone, templateName, parameters, languageCode);
    }

    const msgId = result?.messages?.[0]?.id;
    if (msgId) registerFallbackForMessage(msgId, req.body);

    res.json({
      status: "sent",
      phone: cleanPhone,
      templateName,
      messageId: msgId,
      result
    });
  } catch (error) {
    console.error("Error enviando plantilla:", error?.response?.data || error);

    const fallbackSent = await tryEmailFallback(req.body);

    const errData = error?.response?.data || {};
    res.status(500).json({
      error: "Error al enviar la plantilla",
      code: errData.error?.code,
      details: errData.error?.message || error.message,
      fullError: errData,
      fallbackEmailSent: fallbackSent
    });
  }
});

// ============================================================================
// CAMPAÑAS (llamadas solo desde Cloud Functions de meetings-app)
// ============================================================================

// Exige el header x-api-key = CAMPAIGN_API_KEY. Si la variable no está
// configurada, los endpoints quedan deshabilitados (falla cerrado).
const requireCampaignApiKey = (req, res, next) => {
  const expected = process.env.CAMPAIGN_API_KEY;
  if (!expected) {
    return res.status(503).json({ error: "CAMPAIGN_API_KEY no está configurado en el servidor" });
  }
  if (req.get("x-api-key") !== expected) {
    return res.status(401).json({ error: "Unauthorized" });
  }
  next();
};

// Lista las plantillas aprobadas de la cuenta, con sus componentes, para que el
// admin elija una y mapee sus variables.
app.get("/api/templates", requireCampaignApiKey, async (req, res) => {
  try {
    const status = req.query.status === "all" ? "" : "APPROVED";
    const templates = await listTemplates({ status });
    res.json({ templates });
  } catch (error) {
    console.error("Error listando plantillas:", error?.response?.data || error.message);
    const errData = error?.response?.data || {};
    res.status(500).json({
      error: "Error al listar las plantillas",
      details: errData.error?.message || error.message
    });
  }
});

// Crea una plantilla y la envía a revisión de Meta (Gen.ON de GenCampus).
// Body: { name, language, category, components, parameter_format? } con el
// formato de la API de Meta. Responde { id, status, category } o propaga el
// error de Meta (p. ej. nombre duplicado o variables mal formadas).
app.post("/api/templates", requireCampaignApiKey, async (req, res) => {
  const { name, language, category, components } = req.body || {};
  if (!name || !language || !category || !Array.isArray(components)) {
    return res.status(400).json({ error: "Faltan datos: name, language, category, components" });
  }
  try {
    res.json(await createTemplate(req.body));
  } catch (error) {
    const errData = error?.response?.data || {};
    console.error("Error creando plantilla:", errData.error || error.message);
    res.status(error?.response?.status || 500).json({
      error: "Error al crear la plantilla",
      code: errData.error?.code,
      details: errData.error?.error_user_msg || errData.error?.message || error.message
    });
  }
});

// Analítica diaria por plantilla (enviados/entregados/leídos) de Meta.
// Query: start, end (unix en segundos), templateIds (opcional, separados por coma).
app.get("/api/template-analytics", requireCampaignApiKey, async (req, res) => {
  const start = Number(req.query.start);
  const end = Number(req.query.end);
  if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) {
    return res.status(400).json({ error: "start y end (unix en segundos) son requeridos y end debe ser mayor" });
  }
  const templateIds = String(req.query.templateIds || "").split(",").map((s) => s.trim()).filter(Boolean);
  try {
    res.json(await getTemplateAnalytics({ start, end, templateIds }));
  } catch (error) {
    console.error("Error consultando template analytics:", error?.response?.data || error.message);
    const errData = error?.response?.data || {};
    res.status(error?.response?.status || 500).json({
      error: "Error consultando la analítica de plantillas",
      code: errData.error?.code,
      subcode: errData.error?.error_subcode,
      details: errData.error?.error_user_msg || errData.error?.message || error.message
    });
  }
});

// Analítica de mensajes del número principal cada media hora (enviados/entregados).
// Query: start, end (unix en segundos). Meta solo guarda los últimos 365 días.
app.get("/api/message-analytics", requireCampaignApiKey, async (req, res) => {
  const start = Number(req.query.start);
  const end = Number(req.query.end);
  if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) {
    return res.status(400).json({ error: "start y end (unix en segundos) son requeridos y end debe ser mayor" });
  }
  try {
    res.json(await getMessageAnalytics({ start, end }));
  } catch (error) {
    console.error("Error consultando message analytics:", error?.response?.data || error.message);
    const errData = error?.response?.data || {};
    res.status(error?.response?.status || 500).json({
      error: "Error consultando la analítica de mensajes",
      code: errData.error?.code,
      subcode: errData.error?.error_subcode,
      details: errData.error?.error_user_msg || errData.error?.message || error.message
    });
  }
});

// Envía una plantilla a un destinatario de campaña. `components` llega ya armado
// (header/body/botones) con los parámetros de ese destinatario.
app.post("/api/campaign/send", requireCampaignApiKey, async (req, res) => {
  const { to, templateName, languageCode, components = [] } = req.body;

  if (!to || !templateName || !languageCode) {
    return res.status(400).json({ error: "Faltan datos: to, templateName, languageCode" });
  }
  if (!Array.isArray(components)) {
    return res.status(400).json({ error: "components debe ser un arreglo" });
  }

  const cleanPhone = String(to).replace(/[^0-9]/g, "").replace(/^0+/, "");
  if (cleanPhone.length < 10 || cleanPhone.length > 15) {
    return res.status(400).json({ error: "Número de teléfono inválido", code: "invalid_phone" });
  }

  try {
    const result = await sendTemplateComponents(cleanPhone, templateName, languageCode, components);
    res.json({
      status: "sent",
      phone: cleanPhone,
      messageId: result?.messages?.[0]?.id || null
    });
  } catch (error) {
    const errData = error?.response?.data || {};
    console.error(`Error enviando campaña a ...${cleanPhone.slice(-4)}:`, errData.error || error.message);
    // Se propaga el status de Meta (4xx = error del mensaje, 429/5xx = reintentable)
    res.status(error?.response?.status || 500).json({
      error: "Error al enviar la plantilla",
      code: errData.error?.code,
      details: errData.error?.error_data?.details || errData.error?.message || error.message
    });
  }
});

// Invitación de calendario por correo para una reunión de meetings-app (llamada
// solo desde sus Cloud Functions). Body: { method: "PUBLISH"|"REQUEST"|"CANCEL", uid,
// sequence, start, end (ISO), to: { email, name }, eventName, counterpartName?,
// counterpartCompany?, table?, location?, dateLabel?, timeLabel?, accessUrl?,
// logoUrl?, fromName?, alarmMinutes?, isUpdate? }. Ver services/calendarInvite.js
app.post("/api/email/meeting-invite", requireCampaignApiKey, async (req, res) => {
  const d = req.body || {};
  const email = String(d.to?.email || "").trim();
  if (!["PUBLISH", "REQUEST", "CANCEL"].includes(d.method) || !d.uid || !d.start || !d.end || !email || !d.eventName) {
    return res.status(400).json({ error: "Faltan datos: method (PUBLISH|REQUEST|CANCEL), uid, start, end, to.email, eventName" });
  }
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    return res.status(400).json({ error: "Correo inválido", code: "invalid_email" });
  }
  if (isNaN(Date.parse(d.start)) || isNaN(Date.parse(d.end))) {
    return res.status(400).json({ error: "start/end deben ser fechas ISO" });
  }
  try {
    const result = await sendMeetingInvite({ ...d, to: { email, name: d.to?.name } });
    res.json({ status: "sent", messageId: result.messageId });
  } catch (error) {
    console.error(`Error enviando invitación a ${email}:`, error.message);
    const notConfigured = /no configurado/.test(error.message);
    res.status(notConfigured ? 503 : 500).json({ error: "Error al enviar la invitación", details: error.message });
  }
});

// API: Crear un grupo de WhatsApp desde el número de negocio (Groups API).
// Body: { subject, description?, joinApprovalMode?: 'auto_approve' | 'approval_required' }
app.post("/api/groups", async (req, res) => {
  const { subject, description, joinApprovalMode = "auto_approve" } = req.body;

  if (!subject || !String(subject).trim()) {
    return res.status(400).json({ error: "Falta subject (nombre del grupo)" });
  }
  if (!["auto_approve", "approval_required"].includes(joinApprovalMode)) {
    return res.status(400).json({ error: "joinApprovalMode debe ser auto_approve o approval_required" });
  }

  try {
    const result = await createGroup({
      subject: String(subject).trim(),
      description: description ? String(description) : undefined,
      joinApprovalMode
    });
    res.json({ status: "created", groupId: result?.id || null, meta: result });
  } catch (error) {
    const errData = error?.response?.data || {};
    res.status(error?.response?.status || 500).json({
      error: "Error al crear el grupo",
      code: errData.error?.code,
      details: errData.error?.error_data?.details || errData.error?.message || error.message
    });
  }
});

// API: Enviar texto libre por Cloud API (solo dentro de la ventana de 24 h
// desde el último mensaje del usuario, p. ej. respuestas de un bot)
app.post("/api/send-text", async (req, res) => {
  const { to, message } = req.body;

  if (!to || !message) {
    return res.status(400).json({ error: "Faltan datos: to, message" });
  }

  try {
    const cleanPhone = String(to).replace(/[^0-9]/g, '').replace(/^0+/, '');
    if (cleanPhone.length < 10 || cleanPhone.length > 15) {
      return res.status(400).json({ error: "Número de teléfono inválido" });
    }

    // Límite de WhatsApp para mensajes de texto
    const result = await sendTextMessage(cleanPhone, String(message).slice(0, 4096));
    res.json({ status: "sent", phone: cleanPhone, messageId: result?.messages?.[0]?.id });
  } catch (error) {
    const errData = error?.response?.data || {};
    res.status(500).json({
      error: "Error al enviar el mensaje",
      code: errData.error?.code,
      details: errData.error?.message || error.message
    });
  }
});

// API: Enviar botones de respuesta (máx. 3) o una lista (máx. 10 filas) por
// Cloud API. Igual que /api/send-text, solo dentro de la ventana de 24 h.
// Body: { to, body, header?, footer?,
//         buttons?: [{ id, title }],
//         list?: { button, sections: [{ title?, rows: [{ id, title, description? }] }] } }
// Los textos se recortan a los límites de Meta en lugar de rechazar el envío.
app.post("/api/send-interactive", async (req, res) => {
  const { to, body, header, footer, buttons, list } = req.body;

  if (!to || !body || (!buttons?.length && !list?.sections?.length)) {
    return res.status(400).json({ error: "Faltan datos: to, body y buttons o list" });
  }

  const clip = (text, max) => String(text ?? '').slice(0, max);

  try {
    const cleanPhone = String(to).replace(/[^0-9]/g, '').replace(/^0+/, '');
    if (cleanPhone.length < 10 || cleanPhone.length > 15) {
      return res.status(400).json({ error: "Número de teléfono inválido" });
    }

    const interactive = { body: { text: clip(body, 1024) } };
    if (header) interactive.header = { type: 'text', text: clip(header, 60) };
    if (footer) interactive.footer = { text: clip(footer, 60) };

    if (buttons?.length) {
      if (buttons.length > 3) {
        return res.status(400).json({ error: "Máximo 3 botones" });
      }
      interactive.type = 'button';
      interactive.action = {
        buttons: buttons.map((b) => ({
          type: 'reply',
          reply: { id: clip(b.id, 256), title: clip(b.title, 20) }
        }))
      };
    } else {
      const rowCount = list.sections.reduce((n, s) => n + (s.rows?.length || 0), 0);
      if (rowCount < 1 || rowCount > 10) {
        return res.status(400).json({ error: "La lista debe tener entre 1 y 10 filas" });
      }
      interactive.type = 'list';
      interactive.action = {
        button: clip(list.button || 'Ver opciones', 20),
        sections: list.sections.map((s) => ({
          ...(s.title ? { title: clip(s.title, 24) } : {}),
          rows: (s.rows || []).map((r) => ({
            id: clip(r.id, 200),
            title: clip(r.title, 24),
            ...(r.description ? { description: clip(r.description, 72) } : {})
          }))
        }))
      };
    }

    const result = await sendInteractiveMessage(cleanPhone, interactive);
    res.json({ status: "sent", phone: cleanPhone, messageId: result?.messages?.[0]?.id });
  } catch (error) {
    const errData = error?.response?.data || {};
    res.status(500).json({
      error: "Error al enviar el mensaje interactivo",
      code: errData.error?.code,
      details: errData.error?.message || error.message
    });
  }
});

// API: Cerrar sesión y borrar auth
app.post("/api/logout", (req, res) => {
  const { clientId } = req.body;
  if (!clientId) return res.status(400).json({ error: "Falta clientId" });
  logoutClient(clientId, io);
  res.json({ status: "logout", clientId });
});

// API: Listar sesiones activas
app.get("/api/sessions", (req, res) => {
  const list = Object.keys(clients).map((clientId) => {
    const client = clients[clientId];
    let status = "pending";
    if (client.info && client.info.me) status = "ready";
    else if (client.info && client.info.pushname) status = "authenticated";
    return { clientId, status };
  });
  res.json(list);
});

// Websockets
io.on("connection", (socket) => {
  socket.on("join", ({ clientId }) => {
    if (!clientId) return;
    socket.join(clientId);
    const client = getClient(clientId);
    if (client && client.info && client.info.me) {
      socket.emit("status", { status: "ready" });
    }
  });

  socket.on("disconnect", () => {
    // Opcional: cleanup
  });
});

const PORT = process.env.PORT || 3000;
// Global Error Handlers for debugging
process.on('uncaughtException', (err) => {
  console.error('❌ UNCAUGHT EXCEPTION:', err);
  // Keep process alive if possible or let it crash logging
});

process.on('unhandledRejection', (reason, promise) => {
  console.error('❌ UNHANDLED REJECTION:', reason);
});

httpServer.listen(PORT, () => {
  console.log(`🚀 Backend multi-sesión listo en http://localhost:${PORT}`);
});


