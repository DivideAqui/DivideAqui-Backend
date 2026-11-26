/**
 * Senha de convite para grupos privados.
 *
 * O backend não possui campo dedicado no banco: a senha é gerada de forma
 * determinística a partir do id do grupo. A MESMA regra é usada pelo
 * frontend (src/utils/senhaConvite.ts) — o líder copia a senha na página
 * de detalhe da divisão e o convidado digita ao abrir o link de convite.
 */

const normalizar = (valor) =>
  String(valor ?? "").toUpperCase().trim().replace(/[\s-]/g, "");

/** Gera a senha do convite a partir do id do grupo (ex.: "3HL5-U5TM"). */
function gerarSenhaGrupo(gruId) {
  const id = String(gruId);
  let primeiro = 5381;
  let segundo = 52711;

  for (let i = 0; i < id.length; i++) {
    const caractere = id.charCodeAt(i);
    primeiro = (primeiro * 33) ^ caractere;
    primeiro = (primeiro >>> 0) ^ (primeiro >>> 16);
    segundo = (segundo * 31 + caractere * (i + 3)) >>> 0;
  }

  const parteA = (primeiro >>> 0)
    .toString(36)
    .toUpperCase()
    .padStart(4, "0")
    .slice(0, 4);
  const parteB = segundo.toString(36).toUpperCase().padStart(4, "0").slice(0, 4);

  return `${parteA}-${parteB}`;
}

/** Verifica se a senha informada libera a entrada no grupo privado. */
function validarSenhaGrupo(digitada, gruId) {
  return normalizar(digitada) === normalizar(gerarSenhaGrupo(gruId));
}

module.exports = { gerarSenhaGrupo, validarSenhaGrupo, normalizar };
