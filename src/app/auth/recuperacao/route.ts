import { NextResponse, type NextRequest } from 'next/server';
import { createMiddlewareClient } from '@/lib/supabase-middleware';

export async function GET(request: NextRequest) {
    const { supabase, getResponse } = createMiddlewareClient(request);
    const code = request.nextUrl.searchParams.get('code');
    const result = code ? await supabase.auth.exchangeCodeForSession(code) : null;
    const user = result?.data.user;
    const isRecovery = result && 'redirectType' in result.data && result.data.redirectType === 'PASSWORD_RECOVERY';
    const accepted = !!user && !user.is_anonymous && !result.error && isRecovery;

    const response = NextResponse.redirect(new URL(accepted ? '/redefinir-senha' : '/redefinir-senha?erro=1', request.url), 303);
    for (const cookie of getResponse().cookies.getAll()) response.cookies.set(cookie);
    if (accepted) {
        response.cookies.set('cuidarme_recuperacao', user.id, {
            httpOnly: true, secure: request.nextUrl.protocol === 'https:', sameSite: 'lax', path: '/', maxAge: 15 * 60,
        });
    } else {
        response.cookies.delete('cuidarme_recuperacao');
    }
    response.headers.set('Cache-Control', 'private, no-store');
    return response;
}
