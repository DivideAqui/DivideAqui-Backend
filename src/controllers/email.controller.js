const { sendEmail } = require("../services/mailer");

function validarEmail(email) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
}

async function enviarEmail(req, res) {
  const { to, subject, body } = req.body || {};

  if (typeof to !== "string" || !validarEmail(to.trim())) {
    return res.status(400).json({ erro: "Informe um e-mail de destinatário válido." });
  }
  if (typeof subject !== "string" || !subject.trim()) {
    return res.status(400).json({ erro: "O título do e-mail é obrigatório." });
  }
  if (typeof body !== "string" || !body.trim()) {
    return res.status(400).json({ erro: "O corpo do e-mail é obrigatório." });
  }

  try {
    await sendEmail({ to: to.trim(), subject: subject.trim(), text: body });
    return res.status(200).json({ mensagem: "E-mail enviado com sucesso." });
  } catch (error) {
    console.error("Erro ao enviar e-mail:", error.message);
    return res.status(502).json({ erro: "Não foi possível enviar o e-mail." });
  }
}

module.exports = { enviarEmail };
