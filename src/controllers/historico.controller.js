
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

  // Uma participação duplicada não pode aumentar os totais do gráfico.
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
    const usuarioParticipa = participantes.has(String(usuarioId));
    if (!usuarioParticipa || participantes.size === 0) {
      gruposSemValor += 1;
      continue;
    }

    const streaming = Array.isArray(grupo.stream)
      ? grupo.stream[0]
      : grupo.stream;

    const precoStreaming = emCentavos(streaming?.str_valor);
    const precoMensalidade = emCentavos(grupo.mensalidade?.men_valor);
    const itens = Array.isArray(grupo.item) ? grupo.item : [];

    // No schema, men_divisao existe na mensalidade, não no grupo.
    // Sem mensalidade associada, assumimos divisão igualitária.
    const divisaoPersonalizada =
      grupo.mensalidade?.men_divisao === "Personalizada";

    let custoIntegral = null;
    let parcelaDoUsuario = null;
    let divisaoEstimada = false;

    if (divisaoPersonalizada) {
      // O schema item_usuario identifica responsáveis por cada item,
      // mas não guarda valores distintos para cada responsável.
      // Atribuímos cada item somente a seus responsáveis e, quando
      // há mais de um, dividimos igualmente entre eles (estimativa).
      // Não usamos preço de streaming/mensalidade como alternativa,
      // pois dividir por todos contrariaria a modalidade personalizada.
      let custoDosItensDoUsuario = 0;
      let parcelaDosItensDoUsuario = 0;
      let itensDoUsuario = 0;
      let valido = true;

      for (const item of itens) {
        const responsaveis = new Set(
          (item.item_usuario ?? []).map((vinculo) => String(vinculo.usu_id))
        );
        if (!responsaveis.has(String(usuarioId))) {
          continue;
        }

        const valor = emCentavos(item.ite_valor);
        const parcela = valor === null
          ? null
          : parcelaEmCentavos(valor, responsaveis, usuarioId);
        if (valor === null || parcela === null) {
          valido = false;
          break;
        }

        custoDosItensDoUsuario += valor;
        parcelaDosItensDoUsuario += parcela;
        itensDoUsuario += 1;
        if (responsaveis.size > 1) divisaoEstimada = true;
      }

      if (valido && itensDoUsuario > 0) {
        custoIntegral = custoDosItensDoUsuario;
        parcelaDoUsuario = parcelaDosItensDoUsuario;
      }
    } else {
      // Divisão igualitária: todos os participantes dividem o custo
      // do grupo, independentemente das associações em item_usuario.
      // Mantemos a prioridade original para não somar a mesma despesa
      // duas vezes quando mensalidade, streaming e itens coexistem.
      if (precoStreaming !== null) {
        custoIntegral = precoStreaming;
      } else if (precoMensalidade !== null) {
        custoIntegral = precoMensalidade;
      } else if (itens.length > 0) {
        let somaItens = 0;
        let valido = true;
        for (const item of itens) {
          const valor = emCentavos(item.ite_valor);
          if (valor === null) {
            valido = false;
            break;
          }
          somaItens += valor;
        }
        if (valido) custoIntegral = somaItens;
      }

      if (custoIntegral !== null) {
        parcelaDoUsuario = parcelaEmCentavos(
          custoIntegral,
          participantes,
          usuarioId
        );
      }
    }

    if (custoIntegral === null || parcelaDoUsuario === null) {
      gruposSemValor += 1;
      continue;
    }

    // Regra de negócio: se há somente um participante no grupo, não existe
    // economia por compartilhamento, mesmo que vínculos de itens estejam
    // inconsistentes ou apontem para pessoas fora do grupo.
    // O custo integral continua somando na barra azul, mas a economia é zero.
    if (participantes.size === 1) {
      parcelaDoUsuario = custoIntegral;
    }

    

    totalSozinhoCentavos += custoIntegral;
    totalCompartilhadoCentavos += parcelaDoUsuario;
    gruposConsiderados += 1;
    if (divisaoEstimada) gruposComDivisaoEstimada += 1;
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
