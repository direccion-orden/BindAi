import { NextResponse } from "next/server";
import { syncOrdersFromTikTok } from "@/actions/tiktok";

export const dynamic = "force-dynamic";

export async function GET(req: Request) {
  try {
    const { searchParams } = new URL(req.url);
    const companyId = searchParams.get("companyId")?.trim();

    if (!companyId) {
      return NextResponse.json(
        { error: "Missing companyId query parameter" },
        { status: 400 }
      );
    }

    const daysBack = parseInt(searchParams.get("daysBack") || "7", 10);
    const result = await syncOrdersFromTikTok(companyId, daysBack);

    if (result.success) {
      return NextResponse.json(result);
    }
    return NextResponse.json({ error: result.error }, { status: 500 });
  } catch (error: any) {
    console.error("Error in TikTok sync route:", error);
    return NextResponse.json(
      { error: error.message || "Internal server error" },
      { status: 500 }
    );
  }
}
