import { createServerSupabase } from '@/app/lib/serverSupabase'
import { NextResponse } from 'next/server'
import { saveStockSnapshot } from '@/app/lib/stockSnapshot'

export async function POST() {
  try {
    const supabase = createServerSupabase()
    const result = await saveStockSnapshot(supabase)

    return NextResponse.json({
      ok: true,
      count: result.count,
    })
  } catch (error) {
    return NextResponse.json(
      {
        error:
          error instanceof Error
            ? error.message
            : 'Unknown error',
      },
      { status: 500 }
    )
  }
}
