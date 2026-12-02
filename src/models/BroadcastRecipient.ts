/**
 * BroadcastRecipient model
 * Per-recipient delivery record for a Broadcast (a contact, or an external address) — the send queue and the history.
 */
import mongoose, { Document, Schema } from 'mongoose';

export type BroadcastRecipientStatus = 'queued' | 'sending' | 'sent' | 'failed' | 'bounced' | 'complained' | 'skipped';

export interface IBroadcastRecipient extends Document {
  organization_id: mongoose.Types.ObjectId;
  broadcast_id: mongoose.Types.ObjectId;
  /** Missing for external recipients — addresses that aren't contacts in the CRM */
  contact_id?: mongoose.Types.ObjectId | null;
  email: string;
  name?: string;
  status: BroadcastRecipientStatus;
  message_id?: string;
  /** Set when a dispatcher claims this recipient into an Ensend batch */
  claim_id?: string;
  error?: string;
  sent_at?: Date;
  /** First time the tracking image loaded (or a link was clicked) */
  opened_at?: Date | null;
  open_count: number;
  /** First tracked link click */
  clicked_at?: Date | null;
  click_count: number;
  created_at: Date;
  updated_at: Date;
}

const BroadcastRecipientSchema = new Schema<IBroadcastRecipient>(
  {
    organization_id: { type: Schema.Types.ObjectId, ref: 'Organization', required: true },
    broadcast_id: { type: Schema.Types.ObjectId, ref: 'Broadcast', required: true },
    contact_id: { type: Schema.Types.ObjectId, ref: 'Contact', default: null },
    email: { type: String, required: true, lowercase: true, trim: true },
    name: { type: String },
    status: {
      type: String,
      enum: ['queued', 'sending', 'sent', 'failed', 'bounced', 'complained', 'skipped'],
      default: 'queued'
    },
    message_id: { type: String },
    claim_id: { type: String },
    error: { type: String },
    sent_at: { type: Date },
    opened_at: { type: Date, default: null },
    open_count: { type: Number, default: 0 },
    clicked_at: { type: Date, default: null },
    click_count: { type: Number, default: 0 }
  },
  {
    timestamps: { createdAt: 'created_at', updatedAt: 'updated_at' }
  }
);

BroadcastRecipientSchema.index({ broadcast_id: 1, email: 1 }, { unique: true });
BroadcastRecipientSchema.index({ broadcast_id: 1, status: 1 });
BroadcastRecipientSchema.index({ message_id: 1 }, { sparse: true });
BroadcastRecipientSchema.index({ claim_id: 1 }, { sparse: true });

export const BroadcastRecipient = mongoose.model<IBroadcastRecipient>('BroadcastRecipient', BroadcastRecipientSchema);
