// Map provider names. PostgreSQL applies ordering and reservation checks atomically.
export function whatsappDeliveryTransition(status: string) {
    if (status === 'delivered' || status === 'read') return 'delivered';
    if (status === 'failed' || status === 'undelivered' || status === 'canceled') return 'failed';
    if (['accepted', 'scheduled', 'queued', 'sending', 'sent'].includes(status)) return 'accepted';
    return null;
}
