import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "npm:@supabase/supabase-js@2.57.4";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, PUT, DELETE, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization, X-Client-Info, Apikey",
};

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

    // Get all processing videos that have request_id
    const { data: processingVideos, error: fetchError } = await supabase
      .from("generation_history")
      .select("id, request_id, user_id, credits_used, api_key_id")
      .eq("status", "processing")
      .not("request_id", "is", null)
      .limit(50);

    if (fetchError || !processingVideos) {
      return new Response(
        JSON.stringify({ error: "Failed to fetch processing videos" }),
        {
          status: 500,
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        }
      );
    }

    let updated = 0;
    let failed = 0;
    let stillProcessing = 0;

    for (const video of processingVideos) {
      try {
        let apiKeyToUse = null;

        // Get the API key that was used for this video
        if (video.api_key_id) {
          const { data: apiKeyData, error: apiKeyError } = await supabase
            .from("api_keys")
            .select("api_key")
            .eq("id", video.api_key_id)
            .maybeSingle();

          if (!apiKeyError && apiKeyData && apiKeyData.api_key) {
            apiKeyToUse = apiKeyData.api_key;
          }
        }

        // Fallback to user's legacy API key if no api_key_id
        if (!apiKeyToUse) {
          const { data: userData, error: userError } = await supabase
            .from("users")
            .select("api_key")
            .eq("id", video.user_id)
            .maybeSingle();

          if (!userError && userData && userData.api_key) {
            apiKeyToUse = userData.api_key;
          }
        }

        if (!apiKeyToUse) {
          console.error(`No API key found for video ${video.id}`);
          continue;
        }

        const statusResponse = await fetch(
          `https://console.gmicloud.ai/api/v1/ie/requestqueue/apikey/requests/${video.request_id}`,
          {
            method: "GET",
            headers: {
              "Authorization": `Bearer ${apiKeyToUse}`,
            },
          }
        );

        if (!statusResponse.ok) {
          console.error(`Failed to check status for ${video.request_id}`);
          continue;
        }

        const statusData = await statusResponse.json();

        if (statusData.status === "success" && statusData.outcome?.video_url) {
          // Update to completed
          await supabase
            .from("generation_history")
            .update({
              video_url: statusData.outcome.video_url,
              status: "completed",
              completed_at: new Date().toISOString(),
            })
            .eq("id", video.id);
          
          updated++;
        } else if (statusData.status === "failed" || statusData.status === "cancelled") {
          // Mark as failed and refund credits
          await supabase
            .from("generation_history")
            .update({ status: "failed" })
            .eq("id", video.id);

          // Refund credits to the appropriate place
          if (video.api_key_id) {
            // Refund to api_keys table
            const { data: currentApiKey } = await supabase
              .from("api_keys")
              .select("credits")
              .eq("id", video.api_key_id)
              .maybeSingle();

            if (currentApiKey) {
              await supabase
                .from("api_keys")
                .update({ credits: currentApiKey.credits + video.credits_used })
                .eq("id", video.api_key_id);
            }
          } else {
            // Refund to users table (legacy)
            const { data: currentUser } = await supabase
              .from("users")
              .select("credits")
              .eq("id", video.user_id)
              .maybeSingle();

            if (currentUser) {
              await supabase
                .from("users")
                .update({ credits: currentUser.credits + video.credits_used })
                .eq("id", video.user_id);
            }
          }

          failed++;
        } else {
          stillProcessing++;
        }
      } catch (err) {
        console.error(`Error processing video ${video.id}:`, err);
      }
    }

    return new Response(
      JSON.stringify({
        success: true,
        total: processingVideos.length,
        updated,
        failed,
        stillProcessing,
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