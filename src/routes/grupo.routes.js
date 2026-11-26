const express = require("express");
const router = express.Router();
const path = require("path");

const autenticar = require("../middlewares/autenticar");

const {
  criarGrupo,
  listarGrupos,
  listarMinhasDivisoes,
  buscarPorId,
  buscarPorCategoriaNome,
  buscarPorQuantidade,
  procurarPorNomeGeral,
  atualizarGrupo,
  deletarGrupo,
  participarGrupo,
  solicitarParticipacao,
  minhaSolicitacao,
  listarSolicitacoes,
  aprovarSolicitacao,
  rejeitarSolicitacao,
} = require("../controllers/grupo.controller.js");


router.get("/", (req, res) => {
  res.sendFile(path.join(__dirname, "../../public/index.html"));
});

router.get("/grupos/busca/categoria", buscarPorCategoriaNome);
router.get("/grupos/busca/nome", procurarPorNomeGeral);
router.get("/grupos/busca/quantidade/:num", buscarPorQuantidade);

// CRUD
router.post("/grupos", autenticar, criarGrupo);
router.get("/grupos", listarGrupos);
router.get("/grupos/minhas-divisoes", autenticar, listarMinhasDivisoes);
router.post("/grupos/:id/participar", autenticar, participarGrupo);

// Solicitações de participação (grupos privados)
router.post("/grupos/:id/solicitacoes", autenticar, solicitarParticipacao);
router.get("/grupos/:id/solicitacoes/minha", autenticar, minhaSolicitacao);
router.get("/grupos/:id/solicitacoes", autenticar, listarSolicitacoes);
router.post("/grupos/:id/solicitacoes/:solId/aprovar", autenticar, aprovarSolicitacao);
router.post("/grupos/:id/solicitacoes/:solId/rejeitar", autenticar, rejeitarSolicitacao);
router.get("/grupos/:id", buscarPorId);
router.put("/grupos/:id", atualizarGrupo);
router.delete("/grupos/:id", deletarGrupo);


module.exports = router;
