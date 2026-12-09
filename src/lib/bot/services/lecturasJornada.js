import { convertirPalabrasANumeros } from "../../gemini.js";

const NUMERO = "-?\\d+(?:[.,]\\d+)*";
const METROS = { vehiculo: "odometro|kilometraje|km", estandar: "horometro|horas?|hrs?" };

function normalizar(texto) {
  return convertirPalabrasANumeros((texto || "").trim().toLowerCase().normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "").replace(/\bcoma\s+(?=\d)/g, ","));
}

export function lecturaValida(valor) {
  if (typeof valor !== "number" && (typeof valor !== "string" || !valor.trim())) return null;
  const numero = Number(valor);
  return Number.isFinite(numero) && numero >= 0 ? numero : null;
}

function lecturaLocal(valor) {
  if (valor == null) return null;
  const milesChilenos = /^-?\d{1,3}(?:\.\d{3})+(?:,\d+)?$/;
  return lecturaValida((milesChilenos.test(valor) ? valor.replace(/\./g, "") : valor).replace(",", "."));
}

export function leerMedidor(texto, esVehiculo, etapa = "") {
  const entrada = normalizar(texto).replace(/\.$/, "");
  const metro = esVehiculo ? METROS.vehiculo : METROS.estandar;
  const prefijo = `\\b(?:${metro})`;
  const etiqueta = etapa ? `${prefijo}(?:\\s+(?:${etapa}))?` : prefijo;
  const indicado = entrada.match(new RegExp(`${etiqueta}\\b\\s*(?:(?:de|en|marca|es|a|con)\\s+)*[:=]?\\s*(${NUMERO})(?![\\w.,]\\d)`));
  const simple = entrada.match(new RegExp(`^(${NUMERO})(?:\\s*(?:${metro}))?$`));
  return lecturaLocal(indicado?.[1] ?? simple?.[1]);
}

export function leerCambioEquipo(texto, entregaVehiculo, recepcionVehiculo) {
  const entrada = normalizar(texto);
  const partes = entrada.match(/^(.*?)\b(?:recibo|recepcion|tomo|inicio|nuevo)\b(.*)$/);
  if (partes) {
    const entrega = partes[1].replace(/^\s*(?:(?:lo|la)\s+)?(?:entrego|entrega)\s*(?:con\s+)?/, "")
      .replace(/[\s,;]*(?:y\s*)?$/, "");
    const recepcion = partes[2].replace(/^\s+con\s+/, " ").replace(/[.!?]+$/, "");
    return [
      leerMedidor(entrega, entregaVehiculo, "final|entrega"),
      leerMedidor(recepcion, recepcionVehiculo, "inicial|inicio"),
    ];
  }
  const par = entrada.match(new RegExp(`^(${NUMERO})(?:\\s+y\\s+|\\s*[,;/]\\s+|\\s*;\\s*)(${NUMERO})$`));
  return par ? [lecturaLocal(par[1]), lecturaLocal(par[2])] : [null, null];
}
