export function getClinicWhatsAppLink(message?: string): string | null {
    const number = process.env.NEXT_PUBLIC_CLINIC_WHATSAPP_NUMBER?.replace(/\D/g, '') ?? '';
    if (!/^55\d{10,11}$/.test(number)) return null;
    return `https://wa.me/${number}${message ? `?text=${encodeURIComponent(message)}` : ''}`;
}
