import QuickLRU from "quick-lru";
import { CanvasRenderingContext2D } from "skia-canvas";
import { MAX_FONT, MIN_FONT } from "./conts";
import { Font, fonts, getBestFont } from "./fonts";
import { resolveStyle } from "./style";
import { Run, TextStyle } from "./type";

type ContentBox = {
    x: number;
    y: number;
    width: number;
    height: number;
};

type PositionedRun = {
    run: Run;

    //左上基準(行ごとにyは固定←あとからbaselineを考慮して描画される)
    x: number;
    y: number;

    ascent: number;
    descent: number;

    line: number;
    width: number;
    height: number;

    fontSize: number;
};

export type LayoutResult = {
    runs: PositionedRun[];
    width: number;
    height: number;
};

/* =========================================================
   FONT SEARCH
========================================================= */

export function findBestFontSize(
    ctx: CanvasRenderingContext2D,
    runs: Run[],
    defaultTextStyle: Partial<TextStyle>,
    fontFamilies: string[],
    contentBox: ContentBox,
    minFontSize = MIN_FONT,
    maxFontSize = MAX_FONT,
    signal?: AbortSignal
) {
    let low = minFontSize;
    let high = maxFontSize;

    let bestSize = minFontSize;
    let bestLayout: LayoutResult | null = null;

    while (low <= high) {
        if(signal?.aborted) {
            throw new Error("Font size search aborted");
        }
        
        const mid = (low + high) >> 1;

        const layout = layoutRuns(
            ctx,
            runs,
            mid,
            defaultTextStyle,
            fontFamilies,
            contentBox
        );

        if (
            layout.height <= contentBox.height &&
            layout.width <= contentBox.width
        ) {
            bestSize = mid;
            bestLayout = layout;

            low = mid + 1;
        } else {
            high = mid - 1;
        }
    }

    return {
        baseFontSize: bestSize,
        layout: bestLayout!
    };
}

/* =========================================================
   LAYOUT
========================================================= */

function layoutRuns(
    ctx: CanvasRenderingContext2D,
    runs: Run[],
    baseFontSize: number,
    defaultTextStyle: Partial<TextStyle>,
    fontFamilies: string[],
    contentBox: ContentBox
): LayoutResult {
    const MARGIN = 5;
    const positioned: PositionedRun[] = [];

    let x = contentBox.x;
    let y = contentBox.y;
    let line = 1;
    let currentLineStart = 0;
    let maxAscent = 0;
    let maxDescent = 0;

    // Finalize only the current line. The previous implementation filtered
    // the entire positioned array on every newline (quadratic for long text).
    function newline() {
        const lineHeight = Math.max(0, maxAscent + maxDescent);
        for (let i = currentLineStart; i < positioned.length; i++) {
            positioned[i].y += maxAscent;
        }

        y += lineHeight + MARGIN;
        x = contentBox.x;
        line++;
        currentLineStart = positioned.length;
        maxAscent = 0;
        maxDescent = 0;
    }

    for (const run of runs) {
        const style = resolveStyle(run.style, defaultTextStyle);
        const fontSize = getEffectiveFontSize(style, baseFontSize);
        const maxFont = Font.getCanvasFont(style, fontFamilies, MAX_FONT);

        if (run.type === "emoji") {
            const size = fontSize;
            if (x + size > contentBox.x + contentBox.width && x !== contentBox.x) {
                newline();
            }

            positioned.push({
                run,
                x,
                y,
                ascent: size * 0.9,
                descent: size * 0.1,
                line,
                width: size,
                height: size,
                fontSize
            });
            maxAscent = Math.max(maxAscent, size * 0.9);
            maxDescent = Math.max(maxDescent, size * 0.1);
            x += size;
            continue;
        }

        for (const part of splitText(run.text)) {
            const measure = measureTextCached(ctx, part, maxFont);
            const scale = fontSize / MAX_FONT;
            const width = measure.width * scale;
            const ascent = measure.actualBoundingBoxAscent * scale;
            const descent = measure.actualBoundingBoxDescent * scale;
            const height = ascent + descent;

            if (
                x + width > contentBox.x + contentBox.width &&
                x !== contentBox.x
            ) {
                newline();
            }
            if (part === "\n") {
                newline();
            }

            positioned.push({
                run: { ...run, text: part },
                x,
                y,
                ascent,
                descent,
                line,
                width,
                height,
                fontSize
            });

            maxAscent = Math.max(maxAscent, ascent);
            maxDescent = Math.max(maxDescent, descent);
            x += width;
        }
    }

    newline();
    const totalHeight = y - contentBox.y - MARGIN;

    const lineWidths: number[] = [];
    for (const p of positioned) {
        lineWidths[p.line] = (lineWidths[p.line] ?? 0) + p.width;
    }

    let width = 0;
    for (const lineWidth of lineWidths) {
        if (lineWidth !== undefined) width = Math.max(width, lineWidth);
    }

    // Center all runs in one pass instead of scanning every run once per line.
    for (const p of positioned) {
        p.x += (width - (lineWidths[p.line] ?? 0)) / 2;
    }

    return { runs: positioned, width, height: totalHeight };
}

function splitText(text: string) {
    return [...text];
}

function getEffectiveFontSize(
    style: Required<TextStyle>,
    baseFontSize: number
) {
    return Math.round(baseFontSize * style.scale);
}

/* =========================================================
   MEASURE
========================================================= */

const measureCache = new QuickLRU<string, TextMetrics>({
    maxSize: 1000
});
const fontSelectionCache = new QuickLRU<string, string>({
    maxSize: 2048
});

function measureTextCached(
    ctx: CanvasRenderingContext2D,
    text: string,
    font: Font
) {
    const fontData = font.toJSON();
    const selectionKey = `${fontData.family.join(",")}_${text}`;
    let fontname: string | undefined = fontSelectionCache.get(selectionKey);

    if (fontname === undefined) {
        fontname = String(
            getBestFont(text, fontData.family as (keyof typeof fonts)[]).fontname
        );
        fontSelectionCache.set(selectionKey, fontname);
    }

    const key = `${fontData.weight}_${fontData.style}_${fontname}_${text}`;
    const cached = measureCache.get(key);
    if (cached != null) return cached;

    ctx.font = font.toString();
    const measure = ctx.measureText(text);
    measureCache.set(key, measure);
    return measure;
}
