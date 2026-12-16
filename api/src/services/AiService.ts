import { GoogleGenAI } from '@google/genai';
import { AppError } from '../utils/AppError';
import { ParsedReceipt, validateReceipt } from './ReceiptService';

// Modelo de Gemini; se lee al llamar (no al importar) por el orden de carga de dotenv
const DEFAULT_GEMINI_MODEL = 'gemini-4-hydrogen';

// Respaldo de Gemini cuando éste falla
const OPENROUTER_MODEL = 'qwen/qwen3.8-omni-flash';

// OpenRouter pide el formato del audio por nombre, no por mimetype
const AUDIO_FORMATS: Record<string, string> = {
  'audio/mpeg': 'mp3',
  'audio/x-wav': 'wav',
  'audio/wave': 'wav',
  'audio/x-m4a': 'm4a',
};

export interface ParsedExpense {
  descripcion: string;
  monto: number;
  categoria?: string[];
  localization?: string;
  fecha?: string;
  /** Id del miembro que pagó, si se dice explícitamente */
  pagado_por?: string;
}

export interface GroupMemberRef {
  id: string;
  nombre: string;
}

export interface MediaPart {
  buffer: Buffer;
  mimeType: string;
}

/**
 * Lo que manda el usuario: un archivo (foto o PDF de un ticket, o nota de voz), con un mensaje
 * escrito ("apunta la mitad") y/o una nota de voz que lo acompañan, o solo un mensaje escrito
 */
export type ExpenseInput =
  | { kind: 'media'; buffer: Buffer; mimeType: string; text?: string; voice?: MediaPart }
  | { kind: 'text'; text: string };

class AiService {
  // Si Gemini tarda más, cuenta como fallo y se pasa a OpenRouter (en picos de demanda
  // Gemini ha llegado a tardar minutos). OpenRouter tiene su propio límite, para no colgar la petición.
  private geminiTimeoutMs = 30_000;
  private openRouterTimeoutMs = 60_000;

  private get ai(): GoogleGenAI {
    return new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY });
  }

  constructor() {}

  public async parseExpenseFromMedia(buffer: Buffer, mimeType: string, members: GroupMemberRef[] = []): Promise<ParsedExpense[]> {
    return this.parseExpenses({ kind: 'media', buffer, mimeType }, members);
  }

  public async parseExpenseFromText(text: string, members: GroupMemberRef[] = []): Promise<ParsedExpense[]> {
    return this.parseExpenses({ kind: 'text', text }, members);
  }

  /**
   * Lee las líneas de un ticket de compra (foto o PDF). Lanza un error si no se puede leer un
   * total; las líneas que no tengan texto e importe se descartan. Con `articulos` (la lista de la
   * compra), cada línea dice a cuál de ellos corresponde.
   */
  public async parseReceipt(buffer: Buffer, mimeType: string, articulos: string[] = []): Promise<ParsedReceipt> {
    return this.askWithFallback(this.buildReceiptPrompt(articulos), { kind: 'media', buffer, mimeType },
      text => validateReceipt(this.parseJson(text), articulos));
  }

  private buildReceiptPrompt(articulos: string[]): string {
    const lista = articulos.length ? `
- La lista de la compra era: ${JSON.stringify(articulos)}. Si una línea es uno de esos artículos (aunque el ticket lo escriba de otra forma o con la marca), pon en "articulo" ese nombre exactamente como está en la lista. Si no estás seguro o no está en la lista, omite "articulo". Varias líneas pueden ser el mismo artículo.` : '';
    return `Eres un asistente que transcribe tickets de compra con total precisión.
Te voy a pasar la foto o el PDF de un ticket de supermercado o tienda.
Hoy es ${this.today()}. Úsalo para completar el año si el ticket no lo indica.
Devuelve ESTRICTAMENTE un objeto JSON, sin texto adicional ni markdown, con esta estructura:
{
  "tienda": "Nombre del establecimiento, si aparece",
  "fecha": "YYYY-MM-DD, si aparece",
  "total": 0.00,
  "lineas": [
    { "texto": "Texto de la línea tal como aparece en el ticket", "nombre": "Nombre claro del artículo", "categoria": "Comida", ${articulos.length ? '"articulo": "Artículo de la lista", ' : ''}"cantidad": 1, "importe": 0.00 }
  ]
}
Reglas:
- "total" es el importe total pagado que figura en el ticket, en euros.
- Una entrada en "lineas" por cada artículo del ticket, en el mismo orden. "importe" es el importe de esa línea (precio × cantidad), en euros.
- "nombre" es el artículo escrito como lo diría una persona, sin abreviaturas ni códigos y con la marca y el tamaño si aparecen (por ejemplo, "LECHE ENT. HACEND. 1L" es "Leche entera Hacendado 1 L"). Si no sabes qué es, repite el texto.
- "categoria" es una sola palabra o dos en castellano para el tipo de artículo: Comida, Bebidas, Alcohol, Limpieza, Higiene, Hogar, Mascotas, Bebé, Farmacia... Usa siempre el mismo nombre para el mismo tipo.
- En los descuentos, "nombre", "categoria" y "articulo" se pueden omitir.${lista}
- "cantidad" son las unidades o los kilos/litros de la línea si el ticket los indica; si no, omítela.
- Los descuentos, cupones y promociones van como líneas con importe negativo.
- No incluyas como líneas el subtotal, el IVA, el total, la forma de pago ni el cambio.
- No inventes líneas que no se lean. No devuelvas datos de la tarjeta, del cliente ni del pago.
- Si no es un ticket o no se puede leer el total, devuelve {"total": 0, "lineas": []}.`;
  }

  private async parseExpenses(input: ExpenseInput, members: GroupMemberRef[]): Promise<ParsedExpense[]> {
    return this.askWithFallback(this.buildPrompt(input.kind, members), input, text => this.parseResponse(text));
  }

  /**
   * Manda `prompt` y el mensaje (texto, foto o audio) a la IA, que debe contestar con un JSON,
   * y lo pasa por `parse`. Si Gemini falla (o su respuesta no se puede leer), lo intenta con
   * OpenRouter. Lo usa también el asistente de la barra.
   */
  public async askWithFallback<T>(prompt: string, input: ExpenseInput, parse: (text: string) => T): Promise<T> {
    if (input.kind === 'media' && input.mimeType.startsWith('video/')) {
      throw new AppError('Gemini no soporta vídeos. Por favor graba solo nota de voz o sube una foto.', 400);
    }
    try {
      return parse(await this.askGemini(prompt, input));
    } catch (geminiError) {
      console.error('Error procesando con Gemini:', geminiError);
      if (!process.env.OPENROUTER_API_KEY) {
        throw this.toAppError(geminiError);
      }
      try {
        return parse(await this.askOpenRouter(prompt, input));
      } catch (fallbackError) {
        console.error('Error procesando con OpenRouter:', fallbackError);
        throw this.toAppError(fallbackError);
      }
    }
  }

  /** Quita las vallas de markdown que a veces añade la IA y lee el JSON. */
  public parseJson(responseText: string): unknown {
    if (!responseText) throw new Error('Respuesta vacía');
    let cleanedText = responseText.trim();
    if (cleanedText.startsWith('```json')) {
      cleanedText = cleanedText.replace(/^```json\n/, '').replace(/\n```$/, '');
    } else if (cleanedText.startsWith('```')) {
      cleanedText = cleanedText.replace(/^```\n/, '').replace(/\n```$/, '');
    }
    try {
      return JSON.parse(cleanedText);
    } catch (parseError) {
      console.error('Raw AI Response:', responseText);
      throw parseError;
    }
  }

  private buildPrompt(kind: ExpenseInput['kind'], members: GroupMemberRef[]): string {
    const source = kind === 'text'
      ? 'Te voy a pasar un mensaje escrito por mí en el que te cuento uno o varios gastos.'
      : 'Te voy a pasar un archivo (puede ser una imagen o un PDF de un ticket/factura, o una grabación de voz mía diciéndote gastos).';
    const payer = members.length > 0
      ? `
Estos son los miembros del grupo (id y nombre): ${JSON.stringify(members)}.
Si se dice explícitamente quién pagó un gasto y coincide con uno de estos miembros, añade "pagado_por" con su id. Si no se dice o no coincide con ninguno, no incluyas "pagado_por".`
      : '';

    return `Eres un asistente financiero ultra-preciso.
${source}
Hoy es ${this.today()}. Usa esta fecha para resolver fechas relativas como "ayer", "anteayer" o "el lunes", y para completar el año si el ticket no lo indica.
Tu única tarea es extraer la información de los gastos y devolverla ESTRICTAMENTE en formato JSON, sin texto adicional, sin markdown, solo el objeto JSON crudo.

El JSON debe ser un ARRAY de objetos con exactamente esta estructura:
[
  {
    "descripcion": "Descripción concisa del gasto",
    "monto": 0.00,
    "categoria": ["NombreCategoria"],
    "localization": "Lugar o establecimiento (si se menciona o aparece en el ticket)",
    "fecha": "Fecha en formato ISO 8601 (YYYY-MM-DDTHH:mm:ss.sssZ) si aparece o se menciona. Si no hay hora, asume 12:00:00Z"
  }
]
${payer}
Deduce la categoría del gasto y añádela como un array de strings en el campo "categoria".
Queremos que seas muy preciso con la categoría (por ejemplo, si es Cerveza, usa ["Alcohol"] o ["Bebidas"] en lugar del genérico ["Ocio"]; si es un billete de tren, usa ["Tren"] en lugar de ["Transporte"]).
No te ciñas a categorías genéricas preexistentes, sé lo más descriptivo y exacto posible.

Si la imagen es un recibo con múltiples productos o ítems, agrúpalos si es lógico o devuélvelos como elementos separados en el array, según lo que parezca más un 'gasto individual'. Si no hay información sobre ningún gasto, devuelve un array vacío [].`;
  }

  // Fecha de hoy en España (el servidor corre en UTC), p. ej. "viernes, 30 de octubre de 2026 (2026-10-30)"
  private today(): string {
    const now = new Date();
    const timeZone = 'Europe/Madrid';
    const long = now.toLocaleDateString('es-ES', { timeZone, weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' });
    const iso = now.toLocaleDateString('sv-SE', { timeZone });
    return `${long} (${iso})`;
  }

  private async askGemini(prompt: string, input: ExpenseInput): Promise<string> {
    const content = input.kind === 'text'
      ? [`Mensaje: ${input.text}`]
      : [
        { inlineData: { data: input.buffer.toString('base64'), mimeType: input.mimeType } },
        ...(input.voice ? [
          'Nota de voz que acompaña al archivo:',
          { inlineData: { data: input.voice.buffer.toString('base64'), mimeType: input.voice.mimeType } }
        ] : []),
        ...(input.text ? [`Mensaje que acompaña al archivo: ${input.text}`] : [])
      ];
    const response = await this.ai.models.generateContent({
      model: process.env.GEMINI_MODEL || DEFAULT_GEMINI_MODEL,
      contents: [prompt, ...content],
      config: {
        responseMimeType: 'application/json',
        abortSignal: AbortSignal.timeout(this.geminiTimeoutMs),
      }
    });
    return response.text || '';
  }

  private async askOpenRouter(prompt: string, input: ExpenseInput): Promise<string> {
    const content = input.kind === 'text'
      ? [{ type: 'text', text: `Mensaje: ${input.text}` }]
      : [
        this.toOpenRouterMedia(input.buffer.toString('base64'), input.mimeType),
        ...(input.voice ? [
          { type: 'text', text: 'Nota de voz que acompaña al archivo:' },
          this.toOpenRouterMedia(input.voice.buffer.toString('base64'), input.voice.mimeType)
        ] : []),
        ...(input.text ? [{ type: 'text', text: `Mensaje que acompaña al archivo: ${input.text}` }] : [])
      ];
    const response = await fetch('https://openrouter.ai/api/v1/chat/completions', {
      method: 'POST',
      signal: AbortSignal.timeout(this.openRouterTimeoutMs),
      headers: {
        Authorization: `Bearer ${process.env.OPENROUTER_API_KEY}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model: OPENROUTER_MODEL,
        messages: [{
          role: 'user',
          content: [{ type: 'text', text: prompt }, ...content],
        }],
      }),
    });
    if (!response.ok) {
      throw new Error(`OpenRouter ${response.status}: ${await response.text()}`);
    }
    const json = await response.json() as { choices?: { message?: { content?: string } }[] };
    return json.choices?.[0]?.message?.content || '';
  }

  private toOpenRouterMedia(data: string, mimeType: string) {
    if (mimeType.startsWith('audio/')) {
      const format = AUDIO_FORMATS[mimeType] || mimeType.slice('audio/'.length);
      return { type: 'input_audio', input_audio: { data, format } };
    }
    if (mimeType === 'application/pdf') {
      return { type: 'file', file: { filename: 'documento.pdf', file_data: `data:${mimeType};base64,${data}` } };
    }
    return { type: 'image_url', image_url: { url: `data:${mimeType};base64,${data}` } };
  }

  private parseResponse(responseText: string): ParsedExpense[] {
    const parsedData = this.parseJson(responseText);

    if (!Array.isArray(parsedData)) {
      throw new Error('Formato JSON inválido devuelto por la IA (no es un array)');
    }

    for (const item of parsedData as any[]) {
      if (typeof item.descripcion !== 'string' || typeof item.monto !== 'number') {
        throw new Error('Formato JSON inválido devuelto por la IA dentro del array');
      }
    }

    return parsedData as ParsedExpense[];
  }

  private toAppError(error: unknown): AppError {
    const errorStr = error instanceof Error ? error.message : String(error);
    return new AppError(`FALLO IA: ${errorStr}`, 500);
  }
}

export default new AiService();
