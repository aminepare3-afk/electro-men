import { SHOP_WHATSAPP_NUMBER } from '../config/shop';

/**
 * Construction du message WhatsApp envoyé par le CLIENT à la boutique
 * au moment de valider son panier.
 *
 * Le message doit être lisible et complet : le commerçant ne reçoit plus la
 * commande dans l'admin, donc tout ce qui compte pour la traiter doit être ici.
 */

export interface WhatsAppOrderItem {
  name: string;
  mpn?: string;
  quantity: number;
  unitPrice: number;
}

export interface WhatsAppOrderDraft {
  items: WhatsAppOrderItem[];
  subtotalFcfa: number;
  deliveryFee: number;
  totalFcfa: number;
  customerName: string;
  phone: string;
  city: string;
  neighborhood?: string;
  deliveryMethod: string;
  paymentMethod?: 'cash' | 'orange_money' | 'moov_money';
  paymentReference?: string;
  notes?: string;
  latitude?: number | null;
  longitude?: number | null;
  addressText?: string | null;
}

const PAYMENT_LABELS: Record<string, string> = {
  cash: 'Espèces à la livraison',
  orange_money: 'Orange Money',
  moov_money: 'Moov Money',
};

const MAX_ITEMS_SHOWN = 15;

const fcfa = (value: number) => `${Math.round(Number(value) || 0).toLocaleString('fr-FR')} FCFA`;

export function buildOrderWhatsAppMessage(order: WhatsAppOrderDraft): string {
  const lines: string[] = [];

  lines.push('Bonjour ELECTRO MEN 👋');
  lines.push('');
  lines.push('Je souhaite passer commande :');
  lines.push('');

  const shown = order.items.slice(0, MAX_ITEMS_SHOWN);
  for (const item of shown) {
    const lineTotal = item.unitPrice * item.quantity;
    const ref = item.mpn ? ` (${item.mpn})` : '';
    lines.push(`• ${item.name}${ref} — ${item.quantity} × ${fcfa(item.unitPrice)} = ${fcfa(lineTotal)}`);
  }
  const hiddenCount = order.items.length - shown.length;
  if (hiddenCount > 0) {
    lines.push(`• … et ${hiddenCount} autre(s) article(s) du panier`);
  }

  lines.push('');
  lines.push(`Sous-total : ${fcfa(order.subtotalFcfa)}`);
  lines.push(`Livraison : ${order.deliveryFee > 0 ? fcfa(order.deliveryFee) : 'à confirmer'}`);
  lines.push(`*Total : ${fcfa(order.totalFcfa)}*`);
  lines.push('');

  lines.push(`👤 Nom : ${order.customerName}`);
  lines.push(`📞 Téléphone : ${order.phone}`);

  const place = [order.city, order.neighborhood].filter(Boolean).join(', ');
  lines.push(`📍 ${order.deliveryMethod}${place ? ` — ${place}` : ''}`);

  if (order.addressText) {
    lines.push(`🏠 Repère : ${order.addressText.slice(0, 200)}`);
  }
  if (typeof order.latitude === 'number' && typeof order.longitude === 'number') {
    lines.push(`🗺️ Position GPS : https://maps.google.com/?q=${order.latitude},${order.longitude}`);
  }

  const payment = PAYMENT_LABELS[order.paymentMethod || 'cash'] || PAYMENT_LABELS.cash;
  const paymentRef = order.paymentReference ? ` (réf. ${order.paymentReference})` : '';
  lines.push(`💳 Paiement : ${payment}${paymentRef}`);

  if (order.notes) {
    lines.push(`📝 Précision : ${order.notes.slice(0, 300)}`);
  }

  lines.push('');
  lines.push('Merci de me confirmer la disponibilité et le délai de livraison.');

  return lines.join('\n');
}

/** Lien wa.me prêt à ouvrir, avec le récapitulatif de commande pré-rempli. */
export function buildOrderWhatsAppUrl(order: WhatsAppOrderDraft): string {
  const text = buildOrderWhatsAppMessage(order);
  return `https://wa.me/${SHOP_WHATSAPP_NUMBER}?text=${encodeURIComponent(text)}`;
}
