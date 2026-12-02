/**
 * EmailSuppression model
 * Addresses that must not get broadcasts, kept per organization. Contacts carry their
 * own opt-out (Contact.email_opt_out); this covers external recipients — addresses a
 * user typed into a broadcast that aren't contacts in the CRM — so their unsubscribe
 * sticks across broadcasts.
 */
import mongoose, { Document, Schema } from 'mongoose';
import type { EmailOptOutReason } from './Contact';

export interface IEmailSuppression extends Document {
  organization_id: mongoose.Types.ObjectId;
  email: string;
  reason: EmailOptOutReason;
  created_at: Date;
  updated_at: Date;
}

const EmailSuppressionSchema = new Schema<IEmailSuppression>(
  {
    organization_id: { type: Schema.Types.ObjectId, ref: 'Organization', required: true },
    email: { type: String, required: true, lowercase: true, trim: true },
    reason: { type: String, enum: ['unsubscribed', 'bounced', 'complained'], default: 'unsubscribed' }
  },
  {
    timestamps: { createdAt: 'created_at', updatedAt: 'updated_at' }
  }
);

EmailSuppressionSchema.index({ organization_id: 1, email: 1 }, { unique: true });

export const EmailSuppression = mongoose.model<IEmailSuppression>('EmailSuppression', EmailSuppressionSchema);
