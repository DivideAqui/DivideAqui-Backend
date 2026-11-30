
// CONTROLLER TEMPORÁRIO

const prisma = require("../libs/prisma.js");

// Formata datas no padrão brasileiro
function formatarData(data) {
  if (!data) return "00/00/0000";

  const dataObj = new Date(data);

  if (isNaN(dataObj.getTime())) {
    return "00/00/0000";
  }

  const dia = String(dataObj.getUTCDate()).padStart(2, "0");
  const mes = String(dataObj.getUTCMonth() + 1).padStart(2, "0");
  const ano = dataObj.getUTCFullYear();

  return `${dia}/${mes}/${ano}`;
}

// Formata valores monetários
function formatarValor(valor) {
  if (valor === null || valor === undefined) {
    return "R$ 0,00";
  }

  return Number(valor).toLocaleString("pt-BR", {
    style: "currency",
    currency: "BRL",
  });
}

// Resumo do gráfico: compara o custo integral dos grupos com a parcela
// estimada do usuário. Todos os cálculos são feitos em centavos.
function emCentavos(valor) {
  if (valor == null || valor === "") return null;

  const numero = Number(valor);
  if (!Number.isFinite(numero) || numero < 0) return null;

  return Math.round(numero * 100);
}

function participantesDistintos(grupo) {
  return new Set(
    (grupo.participacoes ?? []).map((participacao) => String(participacao.usu_id))
  );
}

// Garante que a soma de parcelas continue igual ao valor original, inclusive
// quando centavos não são divisíveis igualmente por todos os participantes.
function parcelaEmCentavos(valorCentavos, idsParticipantes, usuarioId) {
  const ids = [...idsParticipantes].sort((a, b) => {
    const idA = BigInt(a);
    const idB = BigInt(b);
    return idA < idB ? -1 : idA > idB ? 1 : 0;
  });
  const posicao = ids.indexOf(String(usuarioId));
  if (posicao < 0 || ids.length === 0) return null;

  const parcelaBase = Math.floor(valorCentavos / ids.length);
  const centavosRestantes = valorCentavos % ids.length;
  return parcelaBase + (posicao < centavosRestantes ? 1 : 0);
}

function calcularResumoFinanceiro(participacoes, usuarioId) {
  const gruposUnicos = new Map();

  // A tabela `participar` não impede, no schema, registros duplicados.
  // Cada grupo só deve ser contabilizado uma vez no gráfico.
  for (const participacao of participacoes) {
    if (participacao.grupo) {
      gruposUnicos.set(participacao.grupo.gru_id, participacao.grupo);
    }
  }

  let totalSozinhoCentavos = 0;
  let totalCompartilhadoCentavos = 0;
  let gruposConsiderados = 0;
  let gruposSemValor = 0;
  let gruposComDivisaoEstimada = 0;

  for (const grupo of gruposUnicos.values()) {
    const participantes = participantesDistintos(grupo);
    const quantidade = participantes.size;
    const streaming = Array.isArray(grupo.stream) ? grupo.stream[0] : grupo.stream;

    // Não somar duas vezes a mesma cobrança quando há streaming e mensalidade.
    const precoStreaming = emCentavos(streaming?.str_valor);
    const precoMensalidade = emCentavos(grupo.mensalidade?.men_valor);

    let custoIntegral = null;
    let parcelaDoUsuario = null;

    if (precoStreaming !== null) {
      custoIntegral = precoStreaming;
      parcelaDoUsuario = parcelaEmCentavos(custoIntegral, participantes, usuarioId);
    } else if (precoMensalidade !== null) {
      custoIntegral = precoMensalidade;
      parcelaDoUsuario = parcelaEmCentavos(custoIntegral, participantes, usuarioId);

      // O schema não possui valores individualizados da modalidade personalizada
      // de mensalidade; nesses casos, usa-se uma divisão igual como estimativa.
      if (grupo.mensalidade?.men_divisao === "Personalizada") {
        gruposComDivisaoEstimada += 1;
      }
    } else if (Array.isArray(grupo.item) && grupo.item.length > 0) {
      custoIntegral = 0;
      parcelaDoUsuario = 0;
      let itensValidos = true;

      for (const item of grupo.item) {
        const custoItem = emCentavos(item.ite_valor);
        if (custoItem === null) {
          itensValidos = false;
          break;
        }

        const responsaveis = new Set(
          (item.item_usuario ?? []).map((itemUsuario) => String(itemUsuario.usu_id))
        );
        const participantesDoItem = responsaveis.size > 0 ? responsaveis : participantes;
        if (participantesDoItem.size === 0) {
          itensValidos = false;
          break;
        }

        custoIntegral += custoItem;
        // Com responsáveis definidos, apenas eles pagam pelo item;
        // sem responsáveis, todos os membros do grupo dividem o custo.
        if (participantesDoItem.has(String(usuarioId))) {
          parcelaDoUsuario += parcelaEmCentavos(
            custoItem,
            participantesDoItem,
            usuarioId
          );
        }
      }

      if (!itensValidos) {
        custoIntegral = null;
        parcelaDoUsuario = null;
      }
    }

    if (custoIntegral === null || parcelaDoUsuario === null || quantidade === 0) {
      gruposSemValor += 1;
      continue;
    }

    totalSozinhoCentavos += custoIntegral;
    totalCompartilhadoCentavos += Math.min(custoIntegral, parcelaDoUsuario);
    gruposConsiderados += 1;
  }

  return {
    totalSozinho: totalSozinhoCentavos / 100,
    totalCompartilhado: totalCompartilhadoCentavos / 100,
    economia: Math.max(0, totalSozinhoCentavos - totalCompartilhadoCentavos) / 100,
    gruposConsiderados,
    gruposSemValor,
    gruposComDivisaoEstimada,
  };
}

// Busca o histórico financeiro do usuário logado
async function historicoUsuario(req, res) {
  try {
    const usu_id = BigInt(req.usuario.id);

    // Busca as divisões das quais o usuário participa
    const participacoes = await prisma.participar.findMany({
      where: {
        usu_id: usu_id,
      },
      include: {
        grupo: {
          include: {
            mensalidade: true,
            stream: true,
            item: {
              include: {
                item_usuario: {
                  select: { usu_id: true },
                },
              },
            },
            participacoes: {
              select: { usu_id: true },
            },
          },
        },
      },
    });

    // Monta os dados que serão enviados ao frontend
    const historico = participacoes.map((participacao) => {
      const grupo = participacao.grupo;
      const mensalidade = grupo.mensalidade;
      const streaming = Array.isArray(grupo.stream) ? grupo.stream[0] : grupo.stream;

      const dataVencimento = mensalidade?.men_data_ven ?? streaming?.str_dtvencimento;

      // Verifica o status da mensalidade
      let status = mensalidade?.men_status_pag;

      if (status) {
        status = String(status).toLowerCase().trim();

        if (status === "pago") {
          status = "Pago";
        } else if (status === "atrasado") {
          status = "Atrasado";
        } else {
          status = "Pendente";
        }
      } else if (dataVencimento) {
        const vencimento = new Date(dataVencimento);
        const hoje = new Date();

        hoje.setHours(0, 0, 0, 0);
        vencimento.setHours(0, 0, 0, 0);

        status = vencimento < hoje ? "Atrasado" : "Pendente";
      } else {
        status = "Pendente";
      }

      // Obtém o valor da mensalidade ou da divisão
      const valor =
        mensalidade?.men_valor ??
        streaming?.str_valor ??
        grupo.item?.reduce(
          (total, item) => total + Number(item.ite_valor || 0),
          0
        ) ??
        0;

      return {
        grupo: grupo.gru_nome,
        pagamento: formatarValor(valor),
        dataPagamento: "00/00/0000",
        vencimento: formatarData(dataVencimento),
        status: status,
      };
    });

    const resumoFinanceiro = calcularResumoFinanceiro(participacoes, usu_id);

    return res.status(200).json({
      resumoFinanceiro,
      mensagem:
        historico.length === 0
          ? "Você ainda não participou de nenhuma divisão."
          : "Histórico carregado com sucesso.",
      historico,
    });
  } catch (erro) {
    console.error("Erro ao buscar histórico:", erro);

    return res.status(500).json({
      mensagem: "Erro ao carregar o histórico financeiro.",
    });
  }
}

module.exports = {
  historicoUsuario,
};
