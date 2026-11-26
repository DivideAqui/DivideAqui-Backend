const prisma = require("../libs/prisma.js");
const { Prisma } = require("@prisma/client");
const { criarNotificacao } = require("../services/notificacao.service.js");
const { validarSenhaGrupo } = require("../utils/senhaConvite.js");

/** Calcula as vagas disponíveis de um grupo com include de participacoes + stream. */
function calcularVagas(grupo) {
  const participationCount = grupo.participacoes?.length ?? 0;
  const creatorIsParticipant = grupo.gru_criador_id != null;
  const memberCount = Math.max(1, participationCount + (creatorIsParticipant ? 0 : 1));
  const configuredCapacity = Math.max(memberCount, grupo.gru_num_part ?? grupo.gru_num_vagas ?? memberCount);
  const maxParticipants = grupo.stream?.[0]?.str_telas == null
    ? configuredCapacity
    : Math.min(configuredCapacity, grupo.stream[0].str_telas);
  return Math.max(0, maxParticipants - memberCount);
}

function formatResult(result) {
  return JSON.parse(
    JSON.stringify(result, (key, value) =>
      typeof value === "bigint" ? value.toString() : value,
    ),
  );
}

async function anexarDetalhesLegados(grupos, cliente = prisma) {
  if (grupos.length === 0) return grupos;

  const ids = grupos.map((grupo) => grupo.gru_id);
  const viagens = await cliente.$queryRaw`SELECT "gru_id", "via_partida", "via_destino", "via_data_inicio", "via_data_fim" FROM "viagem" WHERE "gru_id" IN (${Prisma.join(ids)})`;
  const viagensPorGrupo = new Map(viagens.map((viagem) => [viagem.gru_id, viagem]));

  return grupos.map((grupo) => ({
    ...grupo,
    viagem: viagensPorGrupo.get(grupo.gru_id) ?? null,
  }));
}

async function criarGrupo(req, res) {
  try {
    const campos = ["gru_num_part", "cat_id", "gru_nome", "gru_descricao", "gru_visibilidade", "gru_cor", "gru_icone", "men_id", "gru_num_vagas"];
    const dados = Object.fromEntries(campos.filter((campo) => req.body[campo] !== undefined).map((campo) => [campo, req.body[campo]]));
    if (dados.gru_num_part === undefined || dados.cat_id === undefined) {
      return res.status(400).json({ erro: "Parâmetros obrigatórios ausentes." });
    }

    const categoriaExistente = await prisma.categoria.findUnique({ where: { cat_id: dados.cat_id } });
    if (!categoriaExistente) {
      return res.status(400).json({ erro: "Categoria não encontrada." });
    }
    if (dados.men_id !== undefined) {
      const mensalidadeExistente = await prisma.mensalidade.findUnique({ where: { men_id: dados.men_id } });
      if (!mensalidadeExistente) return res.status(400).json({ erro: "Mensalidade não encontrada." });
    }

    const detalhes = req.body.detalhes ?? {};

    // O criador é identificado pelo token, não pelo corpo da requisição,
    // e precisa ter CPF cadastrado para criar divisões.
    const usuarioIdToken = req.usuario?.id ?? req.usuario?.sub;

    if (!usuarioIdToken || !/^\d+$/.test(String(usuarioIdToken))) {
      return res.status(401).json({ erro: "Usuário não autenticado." });
    }

    const usuarioCriador = await prisma.usuario.findUnique({
      where: { usu_id: Number(String(usuarioIdToken)) },
      select: { usu_id: true, usu_cpf: true },
    });

    if (!usuarioCriador) {
      return res.status(401).json({ erro: "Usuário não autenticado." });
    }

    if (!usuarioCriador.usu_cpf) {
      return res.status(403).json({
        erro: "Complete o cadastro do seu CPF para criar divisões.",
      });
    }

    const creatorId = usuarioCriador.usu_id;
    const creatorName = typeof req.body.gru_criador_nome === "string"
      ? req.body.gru_criador_nome.trim().slice(0, 50)
      : "";

    const itensRecebidos = req.body.itens ?? [];
    if (!Array.isArray(itensRecebidos)) {
      return res.status(400).json({ erro: "A lista de despesas deve ser um array." });
    }
    const itens = [];
    for (const [indice, item] of itensRecebidos.entries()) {
      const nome = typeof item?.ite_nome === "string" ? item.ite_nome.trim() : "";
      const valor = Number(item?.ite_valor);
      const participantesRecebidos = item?.usu_ids;
      if (participantesRecebidos !== undefined && !Array.isArray(participantesRecebidos)) {
        return res.status(400).json({ erro: `Os participantes da despesa ${indice + 1} são inválidos.` });
      }
      const participantes = participantesRecebidos === undefined
        ? (creatorId === null ? [] : [creatorId])
        : [...new Set(participantesRecebidos.map(Number))];

      if (!nome || nome.length > 100 || !Number.isFinite(valor) || valor < 0) {
        return res.status(400).json({ erro: `A despesa ${indice + 1} precisa de nome e valor válido.` });
      }
      if (participantes.some((id) => !Number.isInteger(id) || id < 1)) {
        return res.status(400).json({ erro: `Os participantes da despesa ${indice + 1} são inválidos.` });
      }
      itens.push({ nome, valor, participantes });
    }

    dados.gru_criador_id = creatorId;
    dados.gru_criador_nome = creatorName || null;
    dados.gru_num_vagas = Math.max(0, Number(dados.gru_num_part) - 1);

    if (dados.cat_id === 1 && detalhes.str_telas !== null && detalhes.str_telas !== undefined) {
      const limiteTelas = Number(detalhes.str_telas);
      if (!Number.isInteger(limiteTelas) || limiteTelas < 1 || Number(dados.gru_num_part) > limiteTelas) {
        return res.status(400).json({ erro: "O número de participantes excede o limite de telas do plano." });
      }
    }

    const novo = await prisma.$transaction(async (tx) => {
      const grupo = await tx.grupo.create({ data: dados });

      if (creatorId !== null) {
        await tx.participar.create({ data: { usu_id: creatorId, gru_id: grupo.gru_id } });
      }

      for (const item of itens) {
        if (item.participantes.length > 0) {
          const participacoes = await tx.participar.findMany({
            where: { gru_id: grupo.gru_id, usu_id: { in: item.participantes } },
            select: { usu_id: true },
          });
          if (participacoes.length !== item.participantes.length) {
            const erro = new Error("Cada participante da despesa precisa pertencer ao grupo.");
            erro.statusCode = 400;
            throw erro;
          }
        }

        const novoItem = await tx.item.create({
          data: {
            ite_nome: item.nome,
            ite_valor: item.valor,
            gru_id: grupo.gru_id,
          },
        });
        if (item.participantes.length > 0) {
          await tx.item_usuario.createMany({
            data: item.participantes.map((usu_id) => ({ ite_id: novoItem.ite_id, usu_id })),
            skipDuplicates: true,
          });
        }
      }

      if (dados.cat_id === 1) {
        if (detalhes.str_valor === undefined || Number.isNaN(Number(detalhes.str_valor))) {
          const erro = new Error("O valor do streaming é obrigatório.");
          erro.statusCode = 400;
          throw erro;
        }
        await tx.stream.create({
          data: {
            cat_id: grupo.cat_id,
            gru_id: grupo.gru_id,
            str_plano: typeof detalhes.str_plano === "string" ? detalhes.str_plano.slice(0, 100) : null,
            str_telas: detalhes.str_telas == null ? null : Number(detalhes.str_telas),
            str_valor: Number(detalhes.str_valor),
          },
        });
      }

      if (dados.cat_id === 3) {
        const camposViagem = ["via_partida", "via_destino", "via_data_inicio", "via_data_fim"];
        if (camposViagem.some((campo) => !detalhes[campo])) {
          const erro = new Error("Os dados da viagem são obrigatórios.");
          erro.statusCode = 400;
          throw erro;
        }
        await tx.$executeRaw`INSERT INTO "viagem" ("cat_id", "gru_id", "via_partida", "via_destino", "via_data_inicio", "via_data_fim") VALUES (${grupo.cat_id}, ${grupo.gru_id}, ${detalhes.via_partida}, ${detalhes.via_destino}, ${detalhes.via_data_inicio}::date, ${detalhes.via_data_fim}::date)`;
      }

      return grupo;
    });

    if (creatorId !== null) {
      await criarNotificacao({
        usu_id: creatorId,
        tipo: "DIVISAO_CRIADA",
        mensagem: `Sua divisão "${novo.gru_nome}" foi criada com sucesso. Convide seus amigos para começar a dividir.`,
        destaques: [novo.gru_nome],
        gru_id: novo.gru_id,
      });
    }

    return res.status(201).json(formatResult(novo));
  } catch (error) {
    console.error(error);
    return res.status(error.statusCode || 500).json({ erro: error.statusCode ? error.message : "Erro interno.", detalhes: error.message });
  }
}

async function listarGrupos(req, res) {
  try {
    const grupos = await prisma.grupo.findMany({
      include: {
        mensalidade: true,
        categoria: true,
        stream: true,
        criador: { select: { usu_id: true, usu_nome: true, usu_foto: true } },
        item: { select: { ite_valor: true } },
        participacoes: {
          include: {
            usuario: { select: { usu_id: true, usu_nome: true, usu_foto: true } },
          },
        },
        _count: { select: { participacoes: true } },
      },
      orderBy: { gru_id: "asc" },
    });
    return res.status(200).json(formatResult(await anexarDetalhesLegados(grupos)));
  } catch (error) {
    console.error(error);
    return res.status(500).json({ erro: "Erro interno.", detalhes: error.message });
  }
}

async function buscarPorId(req, res) {
  try {
    const { id } = req.params;

    if (!id || !/^\d+$/.test(id)) {
  return res.status(400).json({
    erro: "ID do grupo inválido ou ausente.",
  });
}

    const grupo = await prisma.grupo.findUnique({
      where: { gru_id: parseInt(id) },
     include: {
    categoria: true,
    mensalidade: true,
    stream: true,
    criador: { select: { usu_id: true, usu_nome: true, usu_foto: true } },
    item: { select: { ite_valor: true } },
    participacoes: {
      include: {
        usuario: { select: { usu_id: true, usu_nome: true, usu_foto: true } },
      },
    },
    _count: { select: { participacoes: true } },
  },
});
    if (!grupo) return res.status(404).json({ erro: "Grupo não encontrado." });
    return res.status(200).json(formatResult((await anexarDetalhesLegados([grupo]))[0]));
  } catch (error) {
    console.error(error);
    return res.status(500).json({ erro: "Erro interno.", detalhes: error.message });
  }
}

async function buscarPorCategoriaNome(req, res) {
  try {
    const { nome } = req.query;
    if (!nome) return res.status(400).json({ erro: "Parametro 'nome' é obrigatório." });
    const grupos = await prisma.grupo.findMany({
      where: { categoria: { cat_nome: { contains: nome, mode: "insensitive" } } },
      include: { categoria: true, mensalidade: true, criador: { select: { usu_id: true, usu_nome: true, usu_foto: true } }, item: { select: { ite_valor: true } }, participacoes: { include: { usuario: { select: { usu_id: true, usu_nome: true, usu_foto: true } } } }, _count: { select: { participacoes: true } } },
    });
    return res.status(200).json(formatResult(await anexarDetalhesLegados(grupos)));
  } catch (error) {
    console.error(error);
    return res.status(500).json({ erro: "Erro interno.", detalhes: error.message });
  }
}

async function buscarPorQuantidade(req, res) {
  try {
    const { num } = req.params;
    const parsed = parseInt(num);
    if (Number.isNaN(parsed)) return res.status(400).json({ erro: "Número inválido." });
    const grupos = await prisma.grupo.findMany({
      where: { gru_num_part: parsed },
      include: { categoria: true, mensalidade: true, criador: { select: { usu_id: true, usu_nome: true, usu_foto: true } }, item: { select: { ite_valor: true } }, participacoes: { include: { usuario: { select: { usu_id: true, usu_nome: true, usu_foto: true } } } }, _count: { select: { participacoes: true } } },
    });
    return res.status(200).json(formatResult(await anexarDetalhesLegados(grupos)));
  } catch (error) {
    console.error(error);
    return res.status(500).json({ erro: "Erro interno.", detalhes: error.message });
  }
}

async function procurarPorNomeGeral(req, res) {
  try {
    const { nome } = req.query;
    if (!nome) return res.status(400).json({ erro: "Parametro 'nome' é obrigatório." });
    const grupos = await prisma.grupo.findMany({
      where: {
        OR: [
          { categoria: { cat_nome: { contains: nome, mode: "insensitive" } } },
        ],
      },
      include: { categoria: true, mensalidade: true, criador: { select: { usu_id: true, usu_nome: true, usu_foto: true } }, item: { select: { ite_valor: true } }, participacoes: { include: { usuario: { select: { usu_id: true, usu_nome: true, usu_foto: true } } } }, _count: { select: { participacoes: true } } },
    });
    return res.status(200).json(formatResult(await anexarDetalhesLegados(grupos)));
  } catch (error) {
    console.error(error);
    return res.status(500).json({ erro: "Erro interno.", detalhes: error.message });
  }
}

async function atualizarGrupo(req, res) {
  try {
    const { id } = req.params;
    const campos = ["gru_num_part", "cat_id", "gru_nome", "gru_descricao", "gru_visibilidade", "gru_cor", "gru_icone", "men_id", "gru_num_vagas"];
    const dados = Object.fromEntries(campos.filter((campo) => req.body[campo] !== undefined).map((campo) => [campo, req.body[campo]]));
    if (dados.cat_id) {
      const cat = await prisma.categoria.findUnique({ where: { cat_id: dados.cat_id } });
      if (!cat) return res.status(400).json({ erro: "Categoria informada não existe." });
    }
    if (dados.men_id) {
      const mensalidade = await prisma.mensalidade.findUnique({ where: { men_id: dados.men_id } });
      if (!mensalidade) return res.status(400).json({ erro: "Mensalidade informada não existe." });
    }
    const atualizado = await prisma.grupo.update({ where: { gru_id: parseInt(id) }, data: dados });
    return res.status(200).json(formatResult(atualizado));
  } catch (error) {
    console.error(error);
    return res.status(500).json({ erro: "Erro interno.", detalhes: error.message });
  }
}

async function deletarGrupo(req, res) {
  try {
    const { id } = req.params;
    await prisma.grupo.delete({ where: { gru_id: parseInt(id) } });
    return res.status(200).json({ mensagem: "Grupo deletado com sucesso." });
  } catch (error) {
    console.error(error);
    return res.status(500).json({ erro: "Erro interno.", detalhes: error.message });
  }
}

async function participarGrupo(req, res) {
  try {
    const { id } = req.params;
    const grupoId = parseInt(id);

    if (isNaN(grupoId) || grupoId < 1) {
      return res.status(400).json({ erro: "ID do grupo inválido." });
    }

    const usuarioId = req.usuario?.id ?? req.usuario?.sub;

    if (!usuarioId || !/^\d+$/.test(String(usuarioId))) {
      return res.status(401).json({ erro: "Usuário não autenticado." });
    }

    const userId = BigInt(usuarioId);

    // Exigir CPF cadastrado para participar de divisões
    const usuarioAtual = await prisma.usuario.findUnique({
      where: { usu_id: Number(String(usuarioId)) },
      select: { usu_cpf: true },
    });

    if (!usuarioAtual) {
      return res.status(404).json({ erro: "Usuário não encontrado." });
    }

    if (!usuarioAtual.usu_cpf) {
      return res.status(403).json({
        erro: "Complete o cadastro do seu CPF para participar das divisões.",
      });
    }

    // Buscar o grupo com suas informações
    const grupo = await prisma.grupo.findUnique({
      where: { gru_id: grupoId },
      include: {
        stream: true,
        participacoes: {
          select: { usu_id: true }
        },
        criador: {
          select: { usu_id: true, usu_nome: true }
        }
      }
    });

    if (!grupo) {
      return res.status(404).json({ erro: "Grupo não encontrado." });
    }

    // Verificar se o usuário já está no grupo
    const jaParticipa = grupo.participacoes.some(p => BigInt(p.usu_id) === userId);
    if (jaParticipa) {
      return res.status(400).json({ erro: "Você já participa deste grupo." });
    }

    // Verificar se o grupo é privado (liberado com a senha de convite)
    if (grupo.gru_visibilidade === false) {
      const senhaInformada = req.body?.senha;
      if (!validarSenhaGrupo(senhaInformada, grupoId)) {
        return res.status(403).json({ erro: "Este grupo é privado. Solicite participação ao líder ou informe a senha de convite." });
      }
    }

    // Calcular vagas disponíveis
    const participationCount = grupo.participacoes.length;
    const creatorIsParticipant = grupo.gru_criador_id != null;
    const memberCount = Math.max(1, participationCount + (creatorIsParticipant ? 0 : 1));
    const configuredCapacity = Math.max(memberCount, grupo.gru_num_part ?? grupo.gru_num_vagas ?? memberCount);
    const maxParticipants = grupo.stream?.[0]?.str_telas == null
      ? configuredCapacity
      : Math.min(configuredCapacity, grupo.stream[0].str_telas);
    const currentMembers = memberCount;
    const slots = Math.max(0, maxParticipants - currentMembers);

    // Verificar se há vagas
    if (slots <= 0) {
      return res.status(400).json({ erro: "Este grupo não possui vagas disponíveis." });
    }

    // Adicionar o usuário ao grupo
    await prisma.participar.create({
      data: {
        usu_id: userId,
        gru_id: grupoId
      }
    });

    // Buscar nome do usuário que entrou
    const usuario = await prisma.usuario.findUnique({
      where: { usu_id: userId },
      select: { usu_nome: true }
    });

    // Notificar o criador do grupo
    if (grupo.gru_criador_id && BigInt(grupo.gru_criador_id) !== userId) {
      await criarNotificacao({
        usu_id: Number(grupo.gru_criador_id),
        tipo: "NOVO_PARTICIPANTE",
        mensagem: `${usuario?.usu_nome || 'Um novo usuário'} entrou no seu grupo "${grupo.gru_nome}".`,
        destaques: [grupo.gru_nome, usuario?.usu_nome || ''],
        gru_id: grupoId
      });
    }

    return res.status(200).json({
      mensagem: "Você entrou no grupo com sucesso!",
      grupo: {
        gru_id: grupo.gru_id,
        gru_nome: grupo.gru_nome
      }
    });

  } catch (error) {
    console.error(error);
    return res.status(500).json({ erro: "Erro interno.", detalhes: error.message });
  }
}

async function listarMinhasDivisoes(req, res) {
  try {

    console.log("Usuário autenticado:", req.usuario);

    const usuarioId = req.usuario?.id ?? req.usuario?.sub;

    console.log("ID utilizado:", usuarioId);

    // restante do código...
   // const usuarioId = req.usuario.id ?? req.usuario.sub;

    if (!usuarioId || !/^\d+$/.test(String(usuarioId))) {
      return res.status(401).json({
        erro: "ID do usuário autenticado inválido.",
      });
    }

    const grupos = await prisma.grupo.findMany({
      where: {
        participacoes: {
          some: {
            usu_id: BigInt(usuarioId),
          },
        },
      },
      include: {
        mensalidade: true,
        categoria: true,
        stream: true,
        criador: {
          select: {
            usu_id: true,
            usu_nome: true,
            usu_foto: true,
          },
        },
        item: {
          select: {
            ite_valor: true,
          },
        },
        participacoes: {
          include: {
            usuario: {
              select: {
                usu_id: true,
                usu_nome: true,
                usu_foto: true,
              },
            },
          },
        },
        _count: {
          select: {
            participacoes: true,
          },
        },
      },
      orderBy: {
        gru_id: "asc",
      },
    });

    return res.status(200).json(formatResult(grupos));
  } catch (error) {
    console.error(error);

    return res.status(500).json({
      erro: "Erro interno ao buscar suas divisões.",
      detalhes: error.message,
    });
  }
}


async function solicitarParticipacao(req, res) {
  try {
    const { id } = req.params;
    const grupoId = parseInt(id);

    if (isNaN(grupoId) || grupoId < 1) {
      return res.status(400).json({ erro: "ID do grupo inválido." });
    }

    const usuarioId = req.usuario?.id ?? req.usuario?.sub;

    if (!usuarioId || !/^\d+$/.test(String(usuarioId))) {
      return res.status(401).json({ erro: "Usuário não autenticado." });
    }

    const userId = BigInt(usuarioId);

    const usuarioAtual = await prisma.usuario.findUnique({
      where: { usu_id: Number(String(usuarioId)) },
      select: { usu_cpf: true, usu_nome: true },
    });

    if (!usuarioAtual) {
      return res.status(404).json({ erro: "Usuário não encontrado." });
    }

    if (!usuarioAtual.usu_cpf) {
      return res.status(403).json({
        erro: "Complete o cadastro do seu CPF para participar das divisões.",
      });
    }

    const grupo = await prisma.grupo.findUnique({
      where: { gru_id: grupoId },
      include: {
        stream: true,
        participacoes: { select: { usu_id: true } },
        solicitacoes: { where: { usu_id: userId }, take: 1 },
      },
    });

    if (!grupo) {
      return res.status(404).json({ erro: "Grupo não encontrado." });
    }

    if (grupo.gru_visibilidade !== false) {
      return res.status(400).json({
        erro: "Este grupo é público. Use o botão 'Participar' para entrar.",
      });
    }

    const jaParticipa = grupo.participacoes.some(p => BigInt(p.usu_id) === userId);
    if (jaParticipa) {
      return res.status(400).json({ erro: "Você já participa deste grupo." });
    }

    const existente = grupo.solicitacoes[0];
    if (existente && existente.sol_status === "PENDENTE") {
      return res.status(200).json({
        mensagem: "Você já tem uma solicitação pendente para este grupo.",
        status: "PENDENTE",
      });
    }
    if (existente && existente.sol_status === "APROVADA") {
      return res.status(200).json({
        mensagem: "Sua solicitação já foi aprovada pelo líder.",
        status: "APROVADA",
      });
    }

    if (calcularVagas(grupo) <= 0) {
      return res.status(400).json({ erro: "Este grupo não possui vagas disponíveis." });
    }

    if (existente) {
      // Solicitação rejeitada antes: o usuário pode pedir novamente.
      await prisma.solicitacao.update({
        where: { sol_id: existente.sol_id },
        data: { sol_status: "PENDENTE", sol_data: new Date() },
      });
    } else {
      await prisma.solicitacao.create({
        data: { usu_id: userId, gru_id: grupoId },
      });
    }

    if (grupo.gru_criador_id && BigInt(grupo.gru_criador_id) !== userId) {
      await criarNotificacao({
        usu_id: Number(grupo.gru_criador_id),
        tipo: "SOLICITACAO_PARTICIPACAO",
        mensagem: `${usuarioAtual.usu_nome} quer entrar na sua divisão "${grupo.gru_nome}".`,
        destaques: [usuarioAtual.usu_nome, grupo.gru_nome],
        gru_id: grupoId,
      });
    }

    return res.status(200).json({
      mensagem: "Solicitação enviada! O líder vai analisar seu pedido.",
      status: "PENDENTE",
    });
  } catch (error) {
    console.error(error);
    return res.status(500).json({ erro: "Erro interno.", detalhes: error.message });
  }
}

async function minhaSolicitacao(req, res) {
  try {
    const { id } = req.params;
    const grupoId = parseInt(id);

    if (isNaN(grupoId) || grupoId < 1) {
      return res.status(400).json({ erro: "ID do grupo inválido." });
    }

    const usuarioId = req.usuario?.id ?? req.usuario?.sub;
    if (!usuarioId || !/^\d+$/.test(String(usuarioId))) {
      return res.status(401).json({ erro: "Usuário não autenticado." });
    }

    const solicitacao = await prisma.solicitacao.findUnique({
      where: {
        usu_id_gru_id: {
          usu_id: BigInt(usuarioId),
          gru_id: grupoId,
        },
      },
    });

    return res.status(200).json({
      status: solicitacao ? solicitacao.sol_status : null,
    });
  } catch (error) {
    console.error(error);
    return res.status(500).json({ erro: "Erro interno.", detalhes: error.message });
  }
}

async function listarSolicitacoes(req, res) {
  try {
    const { id } = req.params;
    const grupoId = parseInt(id);

    if (isNaN(grupoId) || grupoId < 1) {
      return res.status(400).json({ erro: "ID do grupo inválido." });
    }

    const usuarioId = req.usuario?.id ?? req.usuario?.sub;
    if (!usuarioId || !/^\d+$/.test(String(usuarioId))) {
      return res.status(401).json({ erro: "Usuário não autenticado." });
    }

    const grupo = await prisma.grupo.findUnique({
      where: { gru_id: grupoId },
      select: { gru_criador_id: true, gru_nome: true },
    });

    if (!grupo) {
      return res.status(404).json({ erro: "Grupo não encontrado." });
    }

    if (grupo.gru_criador_id == null || BigInt(grupo.gru_criador_id) !== BigInt(usuarioId)) {
      return res.status(403).json({ erro: "Apenas o líder pode ver as solicitações." });
    }

    const pendentes = await prisma.solicitacao.findMany({
      where: { gru_id: grupoId, sol_status: "PENDENTE" },
      orderBy: { sol_data: "asc" },
      include: {
        usuario: { select: { usu_id: true, usu_nome: true, usu_foto: true } },
      },
    });

    return res.status(200).json({
      solicitacoes: pendentes.map((s) => ({
        sol_id: s.sol_id,
        status: s.sol_status,
        data: s.sol_data,
        usuario: {
          usu_id: s.usuario.usu_id.toString(),
          usu_nome: s.usuario.usu_nome,
          usu_foto: s.usuario.usu_foto,
        },
      })),
    });
  } catch (error) {
    console.error(error);
    return res.status(500).json({ erro: "Erro interno.", detalhes: error.message });
  }
}

async function aprovarSolicitacao(req, res) {
  try {
    const { solId } = req.params;
    const solicitacaoId = parseInt(solId);

    if (isNaN(solicitacaoId) || solicitacaoId < 1) {
      return res.status(400).json({ erro: "ID da solicitação inválido." });
    }

    const usuarioId = req.usuario?.id ?? req.usuario?.sub;
    if (!usuarioId || !/^\d+$/.test(String(usuarioId))) {
      return res.status(401).json({ erro: "Usuário não autenticado." });
    }

    const solicitacao = await prisma.solicitacao.findUnique({
      where: { sol_id: solicitacaoId },
      include: {
        grupo: {
          include: { participacoes: { select: { usu_id: true } }, stream: true },
        },
        usuario: { select: { usu_nome: true } },
      },
    });

    if (!solicitacao) {
      return res.status(404).json({ erro: "Solicitação não encontrada." });
    }

    const { grupo } = solicitacao;

    if (grupo.gru_criador_id == null || BigInt(grupo.gru_criador_id) !== BigInt(usuarioId)) {
      return res.status(403).json({ erro: "Apenas o líder pode aprovar solicitações." });
    }

    if (solicitacao.sol_status !== "PENDENTE") {
      return res.status(400).json({ erro: `Esta solicitação já foi ${solicitacao.sol_status.toLowerCase()}.` });
    }

    const jaParticipa = grupo.participacoes.some(
      (p) => BigInt(p.usu_id) === BigInt(solicitacao.usu_id),
    );

    if (!jaParticipa) {
      if (calcularVagas(grupo) <= 0) {
        return res.status(400).json({ erro: "Este grupo não possui vagas disponíveis." });
      }

      await prisma.participar.create({
        data: { usu_id: solicitacao.usu_id, gru_id: grupo.gru_id },
      });
    }

    await prisma.solicitacao.update({
      where: { sol_id: solicitacaoId },
      data: { sol_status: "APROVADA" },
    });

    if (BigInt(grupo.gru_criador_id ?? 0) !== BigInt(solicitacao.usu_id)) {
      await criarNotificacao({
        usu_id: Number(solicitacao.usu_id),
        tipo: "SOLICITACAO_APROVADA",
        mensagem: `Sua solicitação para entrar na divisão "${grupo.gru_nome}" foi aprovada!`,
        destaques: [grupo.gru_nome],
        gru_id: grupo.gru_id,
      });
    }

    return res.status(200).json({
      mensagem: `${solicitacao.usuario.usu_nome} agora participa da divisão "${grupo.gru_nome}".`,
    });
  } catch (error) {
    console.error(error);
    return res.status(500).json({ erro: "Erro interno.", detalhes: error.message });
  }
}

async function rejeitarSolicitacao(req, res) {
  try {
    const { solId } = req.params;
    const solicitacaoId = parseInt(solId);

    if (isNaN(solicitacaoId) || solicitacaoId < 1) {
      return res.status(400).json({ erro: "ID da solicitação inválido." });
    }

    const usuarioId = req.usuario?.id ?? req.usuario?.sub;
    if (!usuarioId || !/^\d+$/.test(String(usuarioId))) {
      return res.status(401).json({ erro: "Usuário não autenticado." });
    }

    const solicitacao = await prisma.solicitacao.findUnique({
      where: { sol_id: solicitacaoId },
      include: {
        grupo: { select: { gru_criador_id: true, gru_nome: true } },
        usuario: { select: { usu_nome: true } },
      },
    });

    if (!solicitacao) {
      return res.status(404).json({ erro: "Solicitação não encontrada." });
    }

    const { grupo } = solicitacao;

    if (grupo.gru_criador_id == null || BigInt(grupo.gru_criador_id) !== BigInt(usuarioId)) {
      return res.status(403).json({ erro: "Apenas o líder pode rejeitar solicitações." });
    }

    if (solicitacao.sol_status !== "PENDENTE") {
      return res.status(400).json({ erro: `Esta solicitação já foi ${solicitacao.sol_status.toLowerCase()}.` });
    }

    await prisma.solicitacao.update({
      where: { sol_id: solicitacaoId },
      data: { sol_status: "REJEITADA" },
    });

    if (BigInt(grupo.gru_criador_id ?? 0) !== BigInt(solicitacao.usu_id)) {
      await criarNotificacao({
        usu_id: Number(solicitacao.usu_id),
        tipo: "SOLICITACAO_REJEITADA",
        mensagem: `Sua solicitação para entrar na divisão "${grupo.gru_nome}" não foi aceita desta vez.`,
        destaques: [grupo.gru_nome],
        gru_id: grupo.gru_id,
      });
    }

    return res.status(200).json({
      mensagem: `Solicitação de ${solicitacao.usuario.usu_nome} rejeitada.`,
    });
  } catch (error) {
    console.error(error);
    return res.status(500).json({ erro: "Erro interno.", detalhes: error.message });
  }
}

module.exports = {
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
};
