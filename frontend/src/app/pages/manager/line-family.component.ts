import { CommonModule } from '@angular/common';
import { Component, EventEmitter, Input, OnDestroy, OnInit, Output } from '@angular/core';
import { Subject, interval } from 'rxjs';
import { takeUntil } from 'rxjs/operators';
import { LineTuitionService } from '../../services/line-tuition.service';

interface Invitation { payers?: { id: string; bank: string; date: string }[]; image?: string; linked?: boolean; expires?: string }
interface Review {
  _id: string; month: string; reason: string; paidAt: string; receivedAt: string; transaction: string;
  students: { _id: string; nickname?: string; firstName: string }[];
  amount: number; excess: number; bank?: string;
  order: { quotes: { student: string; items: { amount: number }[] }[] };
}

@Component({
  standalone: true, selector: 'app-line-family', imports: [CommonModule],
  template: `
    <ng-container *ngIf="enabled">
      <section *ngIf="mode === 'reviews'">
        <header><strong>{{ slipsEnabled ? 'ตรวจสอบสลิป LINE (' + checks.length + ')' : 'การเชื่อมต่อ LINE' }}</strong>
          <button *ngIf="slipsEnabled" (click)="load()">อัปเดต</button>
          <button (click)="open(panel)">ตั้งค่า LINE ผู้จัดการ</button>
        </header>
        <p role="alert" *ngIf="error && !panel.open">{{ error }}</p>
        <article *ngFor="let job of checks">
          <b>{{ job.excess ? 'ชำระเกิน ฿' + job.excess : 'รอ Manager ยืนยัน' }} • {{ job.reason }}</b>
          <p>เดือน {{ job.month }} · รับโอน ฿{{ job.amount | number }} · ธนาคาร {{ job.bank || 'ไม่ทราบบัญชีต้นทาง' }}</p>
          <p *ngFor="let child of job.students">{{ child.nickname || child.firstName }} · ยอดตามบิล ฿{{ share(job, child._id) | number }}</p>
          <small>โอน {{ job.paidAt | date:'dd/MM/yyyy HH:mm:ss':'+0700' }} · ส่ง {{ job.receivedAt | date:'dd/MM/yyyy HH:mm:ss':'+0700' }}</small>
          <p>อ้างอิง {{ job.transaction }}</p>
          <button (click)="showSlip(job._id, slip)">เปิดรูปสลิปจาก LINE</button>
          <div *ngIf="!job.excess">
            <button [disabled]="busy" (click)="decide(job, 'approve')">ยืนยันการชำระเงิน</button>
            <button [disabled]="busy" (click)="decide(job, 'reject')">ไม่อนุมัติ</button>
          </div>
          <div *ngIf="job.excess">
            <p>บันทึกเมื่อดำเนินการภายนอกเสร็จแล้วเท่านั้น ระบบจะไม่โอนเงินหรือใช้เครดิตอัตโนมัติ</p>
            <button [disabled]="busy" (click)="decide(job, 'refunded')">บันทึกคืนเงินแล้ว</button>
            <button [disabled]="busy" (click)="decide(job, 'credit')">บันทึกเครดิตตามที่ตกลง</button>
          </div>
        </article>
      </section>
      <button *ngIf="mode === 'invite'" title="เชื่อมต่อ LINE ผู้ปกครอง" (click)="$event.stopPropagation(); open(panel)">
        <svg width="18" height="18" viewBox="0 0 18 18" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true">
          <path d="M2 2h5v5H2zM11 2h5v5h-5zM2 11h5v5H2zM10 11h3v3h3M10 16h2M16 10v2"/>
        </svg> LINE ผู้ปกครอง
      </button>
      <dialog #slip (close)="image = ''">
        <button (click)="slip.close()">ปิดรูปสลิป</button>
        <img *ngIf="image" [src]="image" alt="หลักฐานการชำระเงิน">
      </dialog>
      <dialog #panel (click)="$event.stopPropagation()" (close)="invite = undefined">
        <header><strong>{{ student ? 'LINE ผู้ปกครอง' : 'LINE ผู้จัดการ' }} {{ name }}</strong>
        <button (click)="panel.close()">ปิด</button></header>
        <p role="alert" *ngIf="error">{{ error }}</p>
        <p *ngIf="busy">กำลังตรวจสอบ…</p>
        <ng-container *ngIf="invite as item">
          <div *ngFor="let payer of item.payers">
            <p>บัญชีประจำ {{ payer.bank }} · ใช้ล่าสุด {{ payer.date | date:'dd/MM/yyyy':'+0700' }}</p>
            <button [disabled]="busy" (click)="remove(payer.id)">เลิกใช้บัญชีประจำนี้</button>
          </div>
          <div *ngIf="item.linked; else unlinked">
            <p>เชื่อมต่อแล้ว</p>
            <button (click)="revoke()" [disabled]="busy">ยกเลิกการเชื่อมต่อ</button>
          </div>
          <ng-template #unlinked>
            <p>ส่งให้เจ้าของ LINE ที่ตรวจสอบแล้วเท่านั้น QR ใช้ครั้งเดียวภายใน 10 นาที การสร้างใหม่จะยกเลิก QR เดิม</p>
            <img *ngIf="item.image" [src]="item.image" alt="QR เชื่อมต่อ LINE">
            <p *ngIf="item.expires">ใช้ได้ถึง {{ item.expires | date:'HH:mm:ss':'+0700' }} น. เวลาไทย</p>
            <button (click)="request(true)" [disabled]="busy">{{ item.image ? 'สร้าง QR ใหม่' : 'สร้าง QR' }}</button>
          </ng-template>
        </ng-container>
      </dialog>
    </ng-container>`,
  styles: [`
    section,dialog{background:white;padding:1rem;border:1px solid #dce2f0;border-radius:16px;color:#142858;overflow-wrap:anywhere}
    section{margin-bottom:1rem}
    header{display:flex;gap:.5rem;align-items:center;flex-wrap:wrap}
    header strong{flex:1}
    article{padding:1rem 0;border-top:1px solid #dce2f0;margin-top:1rem}
    article b,[role=alert]{color:#a13513}
    button{min-height:40px;padding:.4rem .7rem;display:inline-flex;gap:.4rem;align-items:center;border:0;border-radius:10px;cursor:pointer;background:#edf3ff;color:#153f91;font:inherit;font-size:.88rem}
    button:disabled{opacity:.6}
    dialog{width:min(92vw,24rem);margin:auto;box-sizing:border-box}
    dialog::backdrop{background:#07182c80}
    img{display:block;width:100%;max-width:300px;margin:auto}
  `]
})
export class LineFamilyComponent implements OnInit, OnDestroy {
  @Input() mode: 'invite'|'reviews' = 'invite';
  @Input() student = '';
  @Input() name = '';
  @Input() enabled = false;
  slipsEnabled = false;
  @Output() reviewed = new EventEmitter<void>();
  invite?: Invitation;
  checks: Review[] = [];
  busy = false;
  error = '';
  private destroy$ = new Subject<void>();
  constructor(private line: LineTuitionService) {}
  ngOnInit() {
    if (this.mode === 'reviews') this.line.config().pipe(takeUntil(this.destroy$)).subscribe({
      next: cfg => {
        if (!cfg.family) return;
        this.enabled = true;
        this.slipsEnabled = !!cfg.slips;
        if (!this.slipsEnabled) return;
        this.load();
        interval(30000).pipe(takeUntil(this.destroy$)).subscribe(() => { if (!document.hidden && !this.busy) this.load(); });
      }, error: () => {}
    });
  }
  share(job: Review, id: string) {
    return job.order.quotes.find(q => q.student === id)?.items.reduce((sum, i) => sum+i.amount, 0);
  }
  open(panel: HTMLDialogElement) { panel.showModal(); this.request(); }
  revoke() { if (confirm('ยืนยันยกเลิกการเชื่อมต่อ LINE นี้หรือไม่')) this.request(false, true); }
  image = '';
  showSlip(id: string, dialog: HTMLDialogElement) {
    this.line.readFamily<string>('checks/' + id + '/image').pipe(takeUntil(this.destroy$)).subscribe({
      next: image => { this.image = image; dialog.showModal(); },
      error: () => this.error = 'โหลดรูปสลิปไม่ได้ กรุณาตรวจสอบในแชท LINE OA'
    });
  }
  remove(id: string) {
    if (confirm('ยกเลิกบัญชีประจำนี้และอนุญาตให้ระบบจำบัญชีใหม่ในการชำระครั้งต่อไปหรือไม่')) {
      this.request(false, false, id);
    }
  }
  request(issue = false, revoke = false, removePayer?: string) {
    this.busy = true;
    this.error = '';
    this.line.family<Invitation>({ student: this.student, issue, revoke, removePayer }, '/invite').pipe(takeUntil(this.destroy$)).subscribe({
      next: data => { this.invite = data; this.busy = false; },
      error: err => { this.error = err.error?.message || 'เปิด QR ไม่สำเร็จ'; this.busy = false; }
    });
  }
  load() {
    this.line.readFamily<Review[]>('checks').pipe(takeUntil(this.destroy$)).subscribe({
      next: data => this.checks = data,
      error: () => this.error = 'โหลดรายการตรวจสลิปไม่สำเร็จ'
    });
  }
  decide(job: Review, action: string) {
    const note = action === 'approve' ? '' : prompt(action === 'reject' ? 'เหตุผลที่แจ้งให้ผู้ชำระทราบ' : 'เลขอ้างอิงหรือหลักฐานการคืนเงิน / การยินยอมรับเครดิต');
    if (action !== 'approve' && !note?.trim()) return;
    if (!confirm('ยืนยันการดำเนินการรายการ ' + job.transaction + ' จำนวน ' + job.amount + ' บาทหรือไม่')) return;
    this.busy = true;
    this.error = '';
    this.line.family({ action, note }, '/checks/' + job._id).pipe(takeUntil(this.destroy$)).subscribe({
      next: () => { this.busy = false; this.load(); this.reviewed.emit(); },
      error: err => { this.busy = false; this.error = err.error?.message || 'ดำเนินการไม่สำเร็จ'; this.load(); }
    });
  }
  ngOnDestroy() { this.destroy$.next(); this.destroy$.complete(); }
}
