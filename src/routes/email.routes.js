const express = require("express");
const autenticar = require("../middlewares/autenticar");
const { enviarEmail } = require("../controllers/email.controller");

const router = express.Router();

router.post("/emails", autenticar, enviarEmail);

module.exports = router;
