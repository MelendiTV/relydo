import { NextRequest, NextResponse } from "next/server";
import { createClient } from "@supabase/supabase-js";
import { sendOfferPush } from "../../../lib/serverNotifications";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const supabaseAdmin = createClient(
  process.env.NEXT_PUBLIC_SUPABASE_URL!,
  process.env.SUPABASE_SECRET_KEY!,
  {
    auth: {
      persistSession: false,
      autoRefreshToken: false,
    },
  }
);

type Body = {
  offerId?: string;
};

type JwtPayload = {
  session_id?: string;
  [key: string]: unknown;
};

function decodeJwtPayload(
  accessToken: string
): JwtPayload | null {
  try {
    const parts = accessToken.split(".");

    if (parts.length !== 3) {
      return null;
    }

    const payloadPart = parts[1]
      .replace(/-/g, "+")
      .replace(/_/g, "/");

    const padded =
      payloadPart +
      "=".repeat(
        (4 - (payloadPart.length % 4)) % 4
      );

    const json = Buffer.from(
      padded,
      "base64"
    ).toString("utf8");

    return JSON.parse(json) as JwtPayload;
  } catch {
    return null;
  }
}

export async function POST(
  request: NextRequest
) {
  try {
    /*
      1. VALIDAR JWT
    */

    const authorization =
      request.headers.get("authorization");

    if (
      !authorization ||
      !authorization.startsWith("Bearer ")
    ) {
      return NextResponse.json(
        {
          error: "Sesión no válida.",
        },
        {
          status: 401,
        }
      );
    }

    const accessToken = authorization
      .slice("Bearer ".length)
      .trim();

    if (!accessToken) {
      return NextResponse.json(
        {
          error: "Sesión no válida.",
        },
        {
          status: 401,
        }
      );
    }

    /*
      getUser(accessToken) valida realmente
      el token contra Supabase Auth.
    */

    const {
      data: { user },
      error: userError,
    } =
      await supabaseAdmin.auth.getUser(
        accessToken
      );

    if (
      userError ||
      !user
    ) {
      return NextResponse.json(
        {
          error:
            "No encontramos una sesión válida.",
        },
        {
          status: 401,
        }
      );
    }

    /*
      2. CONFIRMAR QUE ES PROFESIONAL
    */

    const {
      data: profile,
      error: profileError,
    } = await supabaseAdmin
      .from("profiles")
      .select("role")
      .eq("id", user.id)
      .maybeSingle();

    if (
      profileError ||
      !profile ||
      profile.role !== "provider"
    ) {
      return NextResponse.json(
        {
          error:
            "Esta operación requiere una cuenta profesional.",
        },
        {
          status: 403,
        }
      );
    }

    /*
      3. VALIDAR SESIÓN PRO ACTIVA

      El JWT ya fue validado arriba.
      Ahora obtenemos su session_id y
      comprobamos que coincida con la
      única sesión autorizada para el PRO.
    */

    const jwtPayload =
      decodeJwtPayload(accessToken);

    const currentSessionId =
      typeof jwtPayload?.session_id ===
      "string"
        ? jwtPayload.session_id.trim()
        : "";

    if (!currentSessionId) {
      return NextResponse.json(
        {
          error:
            "La sesión profesional no contiene un identificador válido.",
          code: "PROVIDER_SESSION_REPLACED",
        },
        {
          status: 409,
        }
      );
    }

    const {
      data: activeSession,
      error: activeSessionError,
    } = await supabaseAdmin
      .from("provider_active_sessions")
      .select("session_id")
      .eq("user_id", user.id)
      .maybeSingle();

    if (activeSessionError) {
      console.error(
        "Error verificando sesión PRO activa:",
        activeSessionError
      );

      return NextResponse.json(
        {
          error:
            "No se pudo verificar la sesión profesional.",
        },
        {
          status: 500,
        }
      );
    }

    if (
      !activeSession ||
      String(activeSession.session_id) !==
        currentSessionId
    ) {
      return NextResponse.json(
        {
          error:
            "Tu cuenta profesional se abrió en otro dispositivo.",
          code: "PROVIDER_SESSION_REPLACED",
        },
        {
          status: 409,
        }
      );
    }

    /*
      4. LEER OFFER ID
    */

    const body =
      (await request.json()) as Body;

    const offerId =
      body.offerId?.trim();

    if (!offerId) {
      return NextResponse.json(
        {
          error: "Falta offerId.",
        },
        {
          status: 400,
        }
      );
    }

    /*
      5. BUSCAR OFERTA Y VERIFICAR
         QUE PERTENECE AL PRO ACTUAL
    */

    const {
      data: oferta,
      error: ofertaError,
    } = await supabaseAdmin
      .from("offers")
      .select(`
        id,
        request_id,
        professional_id,
        price,
        status
      `)
      .eq("id", offerId)
      .eq(
        "professional_id",
        user.id
      )
      .maybeSingle();

    if (
      ofertaError ||
      !oferta
    ) {
      return NextResponse.json(
        {
          error:
            "No encontramos el presupuesto o no pertenece a este profesional.",
        },
        {
          status: 404,
        }
      );
    }

    /*
      6. BUSCAR TRABAJO Y CLIENTE
    */

    const {
      data: trabajo,
      error: trabajoError,
    } = await supabaseAdmin
      .from("service_requests")
      .select(`
        id,
        title,
        customer_id,
        status
      `)
      .eq(
        "id",
        oferta.request_id
      )
      .maybeSingle();

    if (
      trabajoError ||
      !trabajo
    ) {
      return NextResponse.json(
        {
          error:
            "No encontramos el trabajo relacionado con el presupuesto.",
        },
        {
          status: 404,
        }
      );
    }

    if (!trabajo.customer_id) {
      return NextResponse.json({
        success: true,
        devices: 0,
        sent: 0,
        message:
          "La orden no tiene cliente asociado.",
      });
    }

    const price = Number(oferta.price || 0).toFixed(2);
    const push = await sendOfferPush(
      trabajo.customer_id, trabajo.id, oferta.id,
      `${trabajo.title} · Oferta de $${price}`
    );
    const failed = Boolean(push.error || push.mobileError || push.pushFailed || push.mobilePushFailed);
    return NextResponse.json({
      success: !failed,
      customerId: trabajo.customer_id,
      devices: push.pushDevices,
      sent: push.pushSent,
      failed: push.pushFailed,
      removed: push.pushRemoved,
      mobileDevices: push.mobilePushDevices,
      mobileAccepted: push.mobilePushSent,
      mobileFailed: push.mobilePushFailed,
    }, { status: failed && !push.pushSent && !push.mobilePushSent ? 502 : 200 });
  } catch (error) {
    console.error(
      "Error general Push nuevo presupuesto:",
      error
    );

    return NextResponse.json(
      {
        error:
          error instanceof Error
            ? error.message
            : "No se pudo enviar el Push del presupuesto.",
      },
      {
        status: 500,
      }
    );
  }
}