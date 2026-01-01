import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "npm:@supabase/supabase-js@2.57.4";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, PUT, DELETE, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization, X-Client-Info, Apikey",
};

interface GenerateVideoRequest {
  userId: string;
  prompt: string;
  imageUrl?: string;
  aspectRatio: string;
  duration: number;
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") {
    return new Response(null, {
      status: 200,
      headers: corsHeaders,
    });
  }

  try {
    const supabase = createClient(
      Deno.env.get("SUPABASE_URL") ?? "",
      Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? ""
    );

    const { userId, prompt, imageUrl, aspectRatio, duration }: GenerateVideoRequest = await req.json();

    const { data: user, error: userError } = await supabase
      .from("users")
      .select("*")
      .eq("id", userId)
      .maybeSingle();

    if (userError || !user) {
      return new Response(
        JSON.stringify({ error: "User not found" }),
        {
          status: 404,
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        }
      );
    }

    const { data: priceData, error: priceError } = await supabase
      .from("credit_pricing")
      .select("price")
      .eq("duration", duration)
      .maybeSingle();

    if (priceError || !priceData) {
      return new Response(
        JSON.stringify({ error: "Invalid duration or pricing not configured" }),
        {
          status: 400,
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        }
      );
    }

    const creditsNeeded = priceData.price;

    // Get all active API keys for this user, ordered by oldest first (FIFO)
    const { data: apiKeys, error: apiKeysError } = await supabase
      .from("api_keys")
      .select("*")
      .eq("user_id", userId)
      .eq("is_active", true)
      .gte("credits", creditsNeeded)
      .order("created_at", { ascending: true });

    // Try each API key until one succeeds
    let selectedApiKey = null;
    let submitData = null;
    let submitResponse = null;
    let useLegacyCredit = false;

    const size = aspectRatio === "16:9" ? "1280x720" : "720x1280";
    const seconds = duration.toString();

    const payload: any = {
      prompt,
      seconds,
      size,
    };

    if (imageUrl) {
      payload.input_reference = imageUrl;
    }

    // Try API keys from api_keys table first
    if (!apiKeysError && apiKeys && apiKeys.length > 0) {
      for (const apiKey of apiKeys) {
        try {
          submitResponse = await fetch(
            "https://console.gmicloud.ai/api/v1/ie/requestqueue/apikey/requests",
            {
              method: "POST",
              headers: {
                "Authorization": `Bearer ${apiKey.api_key}`,
                "Content-Type": "application/json",
              },
              body: JSON.stringify({
                model: "sora-2",
                payload,
              }),
            }
          );

          submitData = await submitResponse.json();

          if (submitResponse.ok) {
            selectedApiKey = apiKey;
            break;
          }
        } catch (error) {
          console.error(`Failed to use API key ${apiKey.id}:`, error);
          continue;
        }
      }
    }

    // Fallback to legacy user.api_key and user.credits if no API key worked
    if (!selectedApiKey && user.api_key && user.credits >= creditsNeeded) {
      try {
        submitResponse = await fetch(
          "https://console.gmicloud.ai/api/v1/ie/requestqueue/apikey/requests",
          {
            method: "POST",
            headers: {
              "Authorization": `Bearer ${user.api_key}`,
              "Content-Type": "application/json",
            },
            body: JSON.stringify({
              model: "sora-2",
              payload,
            }),
          }
        );

        submitData = await submitResponse.json();

        if (submitResponse.ok) {
          useLegacyCredit = true;
        }
      } catch (error) {
        console.error("Failed to use legacy API key:", error);
      }
    }

    // If still no success, return error
    if (!selectedApiKey && !useLegacyCredit) {
      return new Response(
        JSON.stringify({
          error: submitData?.error || submitData?.message || "Kredit tidak cukup atau semua API key gagal. Silakan coba lagi atau hubungi admin."
        }),
        {
          status: submitResponse?.status || 400,
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        }
      );
    }

    // Create history entry
    const historyData: any = {
      user_id: userId,
      prompt,
      image_url: imageUrl,
      aspect_ratio: aspectRatio,
      duration,
      credits_used: creditsNeeded,
      status: "processing",
      request_id: submitData.request_id,
    };

    if (selectedApiKey) {
      historyData.api_key_id = selectedApiKey.id;
    }

    const { data: historyEntry, error: historyError } = await supabase
      .from("generation_history")
      .insert(historyData)
      .select()
      .single();

    if (historyError || !historyEntry) {
      return new Response(
        JSON.stringify({ error: "Failed to create history entry" }),
        {
          status: 500,
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        }
      );
    }

    // Deduct credits
    if (selectedApiKey) {
      // Deduct from api_keys table
      await supabase
        .from("api_keys")
        .update({ credits: selectedApiKey.credits - creditsNeeded })
        .eq("id", selectedApiKey.id);
    } else if (useLegacyCredit) {
      // Deduct from users table (legacy)
      await supabase
        .from("users")
        .update({ credits: user.credits - creditsNeeded })
        .eq("id", userId);
    }

    return new Response(
      JSON.stringify({
        success: true,
        message: "Video sedang diproses. Silakan tunggu beberapa saat.",
        historyId: historyEntry.id,
        requestId: submitData.request_id,
        usedApiKeyId: selectedApiKey?.id || null,
        usedLegacyCredit: useLegacyCredit,
      }),
      {
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      }
    );
  } catch (error) {
    console.error("Error:", error);
    return new Response(
      JSON.stringify({ error: error.message }),
      {
        status: 500,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      }
    );
  }
});