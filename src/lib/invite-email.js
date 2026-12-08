import nodemailer from "nodemailer";
import { PASSWORD_RESET_URL } from "./auth-return-url.js";

export function inviteEmail(email, tokenHash, from) {
  const url = new URL(PASSWORD_RESET_URL);
  url.hash = new URLSearchParams({ invite: tokenHash }).toString();
  return {
    from: { name: "LukeEquipos", address: from },
    to: { address: email },
    subject: "Invitación a LukeEquipos",
    text: `Te invitaron a la consola de maquinaria LukeEquipos.\n\nAcepta la invitación y crea tu contraseña aquí:\n${url}\n\nSi no esperabas esta invitación, puedes ignorar este correo.`,
    html: `<div lang="es" style="font-family:Arial,sans-serif;color:#14263a;max-width:560px;margin:32px auto">
  <h1 style="font-size:24px">Invitación a LukeEquipos</h1>
  <p>Te invitaron a la consola de maquinaria. Acepta la invitación y crea tu contraseña para entrar.</p>
  <p style="margin:28px 0"><a href="${url}" style="background:#08785a;color:#fff;padding:12px 18px;border-radius:6px;text-decoration:none">Activar mi acceso a LukeEquipos</a></p>
  <p>Si no esperabas esta invitación, puedes ignorar este correo.</p>
</div>`,
  };
}

export function createInviteMailer() {
  const { EQUIPOS_SMTP_HOST: host, EQUIPOS_SMTP_PORT, EQUIPOS_SMTP_USER: user,
    EQUIPOS_SMTP_PASSWORD: pass, EQUIPOS_SMTP_FROM: from } = process.env;
  const port = Number(EQUIPOS_SMTP_PORT || 465);
  if (!host || !user || !pass || !from || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error("SMTP de LukeEquipos sin configurar");
  }
  const transport = nodemailer.createTransport({
    host, port, secure: port === 465, requireTLS: port !== 465, auth: { user, pass },
    connectionTimeout: 10000, greetingTimeout: 10000, socketTimeout: 15000,
    disableFileAccess: true, disableUrlAccess: true,
  });
  return {
    verify: () => transport.verify(),
    send: (email, tokenHash) => transport.sendMail(inviteEmail(email, tokenHash, from)),
  };
}
