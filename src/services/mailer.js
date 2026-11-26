const tls = require("node:tls");

function requiredEnv(name) {
  const value = process.env[name];
  if (!value) throw new Error(`Variável de ambiente ausente: ${name}`);
  return value;
}

function cleanHeader(value, name) {
  const result = String(value).replace(/[\r\n]+/g, " ").trim();
  if (!result) throw new Error(`${name} não pode ficar vazio`);
  return result;
}

function smtpConnection() {
  const socket = tls.connect({
    host: requiredEnv("SMTP_HOST"),
    port: Number(requiredEnv("SMTP_PORT")),
    servername: process.env.SMTP_HOST,
    rejectUnauthorized: true,
  });
  let buffer = "";
  let pending;
  let failure;

  socket.setTimeout(30000, () => socket.destroy(new Error("Tempo limite na conexão SMTP")));
  socket.on("data", (chunk) => {
    buffer += chunk.toString("utf8");
    if (pending && /(?:^|\n)\d{3} /.test(buffer)) {
      const resolve = pending;
      pending = null;
      resolve(buffer);
      buffer = "";
    }
  });
  socket.on("error", (error) => {
    failure = error;
    if (pending) {
      const reject = pending;
      pending = null;
      reject(error);
    }
  });
  socket.on("close", () => {
    if (pending) {
      const reject = pending;
      pending = null;
      reject(failure || new Error("Conexão SMTP encerrada inesperadamente"));
    }
  });

  function response() {
    if (failure) return Promise.reject(failure);
    if (/^\d{3} /.test(buffer)) {
      const result = buffer;
      buffer = "";
      return Promise.resolve(result);
    }
    return new Promise((resolve, reject) => {
      pending = (result) => resolve(result);
      if (failure) {
        pending = null;
        reject(failure);
      }
    });
  }

  async function command(line, expected) {
    socket.write(`${line}\r\n`);
    const reply = String(await response());
    const lastLine = reply.trim().split("\r\n").pop();
    const code = Number(lastLine.slice(0, 3));
    if (!expected.includes(code)) {
      throw new Error(`SMTP recusou o comando (${code}): ${reply.trim().split("\r\n").pop()}`);
    }
    return reply;
  }

  return { socket, response, command };
}

function normalizeBody(value) {
  return String(value).replace(/\r?\n/g, "\r\n");
}

async function sendEmail({ to, subject, text, html }) {
  const host = requiredEnv("SMTP_HOST");
  const user = requiredEnv("SMTP_USER");
  const pass = requiredEnv("SMTP_PASS");
  const recipient = cleanHeader(to, "Destinatário");
  const safeSubject = cleanHeader(subject, "Assunto");
  if (text === undefined || text === null) throw new Error("O texto do email é obrigatório");

  const { socket, response, command } = smtpConnection();
  try {
    const greeting = String(await response());
    if (Number(greeting.slice(0, 3)) !== 220) throw new Error(`SMTP recusou a conexão: ${greeting.trim()}`);
    await command(`EHLO ${host}`, [250]);
    await command("AUTH LOGIN", [334]);
    await command(Buffer.from(user, "utf8").toString("base64"), [334]);
    await command(Buffer.from(pass, "utf8").toString("base64"), [235]);
    await command(`MAIL FROM:<${user.replace(/[<>\r\n]/g, "")}>`, [250]);
    await command(`RCPT TO:<${recipient.replace(/[<>\r\n]/g, "")}>`, [250, 251]);
    await command("DATA", [354]);

    const headers = [
      `From: <${user.replace(/[<>\r\n]/g, "")}>`,
      `To: <${recipient.replace(/[<>\r\n]/g, "")}>`,
      `Subject: =?UTF-8?B?${Buffer.from(safeSubject, "utf8").toString("base64")}?=`,
      `Date: ${new Date().toUTCString()}`,
      "MIME-Version: 1.0",
    ];
    let body;
    if (html !== undefined) {
      const boundary = `alt_${Date.now()}_${Math.random().toString(16).slice(2)}`;
      headers.push(`Content-Type: multipart/alternative; boundary="${boundary}"`);
      body = `--${boundary}\r\nContent-Type: text/plain; charset=UTF-8\r\nContent-Transfer-Encoding: 8bit\r\n\r\n${normalizeBody(text)}\r\n--${boundary}\r\nContent-Type: text/html; charset=UTF-8\r\nContent-Transfer-Encoding: 8bit\r\n\r\n${normalizeBody(html)}\r\n--${boundary}--`;
    } else {
      headers.push("Content-Type: text/plain; charset=UTF-8", "Content-Transfer-Encoding: 8bit");
      body = normalizeBody(text);
    }
    const message = `${headers.join("\r\n")}\r\n\r\n${body}`
      .replace(/(^|\r\n)\./g, "$1..");
    socket.write(`${message}\r\n.\r\n`);
    const sent = String(await response());
    if (Number(sent.slice(0, 3)) !== 250) throw new Error(`SMTP não aceitou a mensagem: ${sent.trim()}`);
    await command("QUIT", [221]);
    return { success: true };
  } catch (error) {
    throw new Error(`Falha ao enviar email: ${error.message}`);
  } finally {
    socket.end();
  }
}

module.exports = { sendEmail };
