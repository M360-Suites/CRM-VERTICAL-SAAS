/**
 * Broadcast model
 * A bulk email sent through Ensend to an audience of contacts, plus any
 * external addresses typed in by the user.
 * Delivered in batches of up to 250; the first batch creates an Ensend
 * broadcast whose ref (ensend_ref) every later batch is added to.
 * Recipients are snapshotted into BroadcastRecipient when the send starts,
 * so the history reflects exactly who it went to.
 */
import mongoose, { Document, Schema } from 'mongoose';
import type { Temperature } from './Contact';

export type BroadcastStatus = 'draft' | 'scheduled' | 'sending' | 'sent' | 'cancelled' | 'failed';

export interface IBroadcastAudience {
  all?: boolean;
  tags?: string[];
  temperature?: Temperature[];
  owner_ids?: mongoose.Types.ObjectId[];
  company_ids?: mongoose.Types.ObjectId[];
  contact_ids?: mongoose.Types.ObjectId[];
  /**
   * Addresses that aren't (necessarily) contacts in the CRM, sent to on top of the
   * contact audience. An address that matches a contact is sent as that contact.
   */
  external_recipients?: IExternalRecipient[];
}

export interface IExternalRecipient {
  email: string;
  name?: string;
}

export interface IBroadcastStats {
  total: number;
  sent: number;
  failed: number;
  bounced: number;
  complained: number;
  skipped: number;
  /** Unique recipients who opened / clicked at least once */
  opened: number;
  clicked: number;
}

export interface IBroadcast extends Document {
  organization_id: mongoose.Types.ObjectId;
  name: string;
  /** Empty while the draft is being written; required to send */
  subject?: string;
  preview_text?: string;
  /** Empty while the draft is being written; required to send */
  html?: string;
  /** The email editor's own JSON (opaque to the backend) so the canvas can reload it */
  design?: unknown;
  template_id?: mongoose.Types.ObjectId;
  audience: IBroadcastAudience;
  status: BroadcastStatus;
  scheduled_at?: Date;
  started_at?: Date;
  completed_at?: Date;
  stats: IBroadcastStats;
  error?: string;
  ensend_ref?: string;
  created_by?: mongoose.Types.ObjectId;
  sent_by?: mongoose.Types.ObjectId;
  created_at: Date;
  updated_at: Date;
}

const BroadcastSchema = new Schema<IBroadcast>(
  {
    organization_id: { type: Schema.Types.ObjectId, ref: 'Organization', required: true },
    name: { type: String, required: true, trim: true, maxlength: 200 },
    subject: { type: String, trim: true, maxlength: 300 },
    preview_text: { type: String, trim: true, maxlength: 300 },
    html: { type: String },
    design: { type: Schema.Types.Mixed },
    template_id: { type: Schema.Types.ObjectId, ref: 'EmailTemplate' },
    audience: {
      type: new Schema<IBroadcastAudience>(
        {
          all: { type: Boolean, default: false },
          tags: [{ type: String }],
          temperature: [{ type: String, enum: ['hot', 'warm', 'cold'] }],
          owner_ids: [{ type: Schema.Types.ObjectId, ref: 'User' }],
          company_ids: [{ type: Schema.Types.ObjectId, ref: 'Company' }],
          contact_ids: [{ type: Schema.Types.ObjectId, ref: 'Contact' }],
          external_recipients: [
            new Schema<IExternalRecipient>(
              {
                email: { type: String, required: true, lowercase: true, trim: true },
                name: { type: String, trim: true, maxlength: 200 }
              },
              { _id: false }
            )
          ]
        },
        { _id: false }
      ),
      default: () => ({ all: true })
    },
    status: {
      type: String,
      enum: ['draft', 'scheduled', 'sending', 'sent', 'cancelled', 'failed'],
      default: 'draft'
    },
    scheduled_at: { type: Date },
    started_at: { type: Date },
    completed_at: { type: Date },
    stats: {
      total: { type: Number, default: 0 },
      sent: { type: Number, default: 0 },
      failed: { type: Number, default: 0 },
      bounced: { type: Number, default: 0 },
      complained: { type: Number, default: 0 },
      skipped: { type: Number, default: 0 },
      opened: { type: Number, default: 0 },
      clicked: { type: Number, default: 0 }
    },
    error: { type: String },
    ensend_ref: { type: String },
    created_by: { type: Schema.Types.ObjectId, ref: 'User' },
    sent_by: { type: Schema.Types.ObjectId, ref: 'User' }
  },
  {
    timestamps: { createdAt: 'created_at', updatedAt: 'updated_at' }
  }
);

BroadcastSchema.index({ organization_id: 1, created_at: -1 });
BroadcastSchema.index({ status: 1, scheduled_at: 1 });

export const Broadcast = mongoose.model<IBroadcast>('Broadcast', BroadcastSchema);
