import { CommonModule } from '@angular/common';
import { Component, Input, OnDestroy, OnInit } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { Subject, interval } from 'rxjs';
import { takeUntil } from 'rxjs/operators';
import { LineTuitionService } from '../../../services/line-tuition.service';

interface Bill {
  month: string; amount: number; status?: string;
  items: { name: string; date: string; amount: number }[];
}
export interface Child { id: string; name: string; bills: Bill[] }
export interface FamilyView {
  children: Child[];
  guardian: boolean;
  order?: { id: string; month: string; amount: number; receiverName?: string; image: string; until: string; students: string[] };
}

@Component({
  standalone: true, selector: 'app-family-bill', imports: [CommonModule, FormsModule],
  template: `
    <section>
      <header *ngIf="!view.order"><h2>ค่าเรียนของฉัน</h2>
        <button class="refresh" (click)="request()" [disabled]="busy">อัปเดตยอด</button>
      </header>
      <p role="alert" *ngIf="error">{{ error }}</p>
      <ng-container *ngIf="view.order as order; else list">
        <article class="kms-sheet" aria-label="ชำระเงินผ่านพร้อมเพย์">
          <div class="kms-mast"><svg viewBox="0 0 36 30" aria-hidden="true" fill="currentColor"><path d="M1 10 18 2l17 8-17 8zM7 15.3l11 5 11-5v7q-11 7-22 0z"/><path d="M33 11v10" stroke="#f9a8d4" stroke-width="2"/><circle cx="33" cy="22" r="2.5" fill="#f9a8d4"/></svg> Know More Sci <span>พร้อมเพย์</span></div>
          <div class="kms-body">
            <p class="kms-period">ค่าเรียนเดือน{{ period(order.month) }}</p>
            <strong>{{ names }}</strong>
            <h2 class="kms-total">฿{{ order.amount | number:'1.2-2' }}</h2>
            <p class="kms-timer" [class.kms-urgent]="seconds <= 60" role="timer">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/></svg> ชำระภายใน {{ remaining }} นาที
            </p>
            <img class="kms-code" [src]="order.image" alt="QR พร้อมเพย์สำหรับชำระยอดรวม" *ngIf="seconds > 0">
            <p class="kms-recipient">ตรวจชื่อผู้รับและยอดก่อนโอน<strong>{{ order.receiverName }}</strong></p>
            <a *ngIf="seconds > 0" class="kms-action" [href]="order.image" download="kms-promptpay.png">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 3v12m-5-5 5 5 5-5M4 16v4h16v-4"/></svg> บันทึก QR
            </a>
            <small>หากบันทึกไม่ได้ ให้แตะรูป QR ค้างไว้</small>
          </div>
          <div class="kms-stub">
            <strong>หลังโอน ส่งสลิปในแชท Know More Sci</strong>
            ส่งรูปที่เห็น QR ชัดเจนภายใน 1 ชั่วโมง
            <small>ถ้าโอนแล้ว อย่าโอนซ้ำแม้หมดเวลา</small>
          </div>
        </article>
        <div class="qr-tools">
          <button (click)="request()" [disabled]="busy">ตรวจสถานะ</button>
          <button (click)="cancel()" [disabled]="busy">ยังไม่ได้โอน ยกเลิก QR</button>
        </div>
      </ng-container>
      <ng-template #list>
        <label *ngIf="months.length">เดือนที่ชำระ
          <select [(ngModel)]="month"><option *ngFor="let m of months" [value]="m">{{ period(m) }}</option></select>
        </label>
        <p *ngIf="!months.length">ไม่มียอดค้างชำระ</p>
        <p *ngIf="canPay && view.children.length > 1 && payable.length">ต้องการชำระค่าเรียนให้ใครคะ</p>
        <p *ngIf="!canPay && payable.length">ชำระและแจ้งโอนผ่านเมนูค่าเรียนในบัญชีนักเรียน KMS</p>
        <article *ngFor="let child of view.children">
          <h3>{{ child.name }}</h3>
          <ng-container *ngIf="bill(child) as b; else clear">
            <details *ngIf="b.items.length">
              <summary>ดูรายละเอียด {{ b.items.length }} คลาส</summary>
              <p *ngFor="let item of b.items">{{ item.date | date:'dd/MM':'+0700' }} {{ item.name }} • ฿{{ item.amount | number }}</p>
            </details>
            <p role="status" *ngIf="b.status">{{ status[b.status] }} กรุณาอย่าโอนซ้ำ</p>
            <strong *ngIf="!canPay && b.amount && !b.status">ยอดค้าง ฿{{ b.amount | number }}</strong>
            <button *ngIf="canPay && b.amount && !b.status" (click)="pay([child])" [disabled]="busy">ชำระค่าเรียน ฿{{ b.amount | number }}</button>
            <ng-container *ngIf="!b.amount && !b.status"><ng-container *ngTemplateOutlet="clear"></ng-container></ng-container>
          </ng-container>
          <ng-template #clear><p>ไม่มียอดค้างชำระ{{ month ? ' เดือน ' + period(month) : '' }}</p></ng-template>
        </article>
        <button class="all" *ngIf="canPay && payable.length > 1" [disabled]="busy" (click)="pay(payable)">ชำระรวม {{ payable.length }} คน • ฿{{ sum(payable) | number }}</button>
      </ng-template>
    </section>`,
  styleUrls: ['./qr-sheet.css'],
  styles: [`
    section{max-width:32rem;margin:auto;color:#182c52;overflow-wrap:anywhere}
    header,label{display:flex;align-items:center;justify-content:space-between;gap:.6rem;flex-wrap:wrap}
    h2,h3{margin:.5rem 0}
    select,button{font:inherit;border-radius:12px;min-height:46px;padding:.6rem 1rem}
    select{background:white;border:1px solid #cbd6eb;color:inherit}
    article:not(.kms-sheet){background:white;border:1px solid #dae2f0;border-radius:18px;padding:1rem;margin:1rem 0;box-shadow:0 4px 16px #1933620d}
    button{width:100%;background:#2447a8;border:0;color:white;cursor:pointer;font-weight:600}
    button:disabled{opacity:.6}
    .refresh,.qr-tools button{background:#e9f0ff;color:#183e91;width:auto}
    .all{background:#057556}
    summary{min-height:44px;cursor:pointer}
    .qr-tools{display:flex;justify-content:center;flex-wrap:wrap;margin:.75rem auto;gap:.3rem}
    .qr-tools button{padding:.5rem .7rem;font-size:.9rem;background:transparent;text-decoration:underline;text-underline-offset:.22em}
    [role=alert]{color:#a42828}
  `]
})
export class FamilyBillComponent implements OnInit, OnDestroy {
  @Input() view!: FamilyView;
  @Input() canPay = false;
  @Input() token = '';
  @Input() month = '';
  readonly status: Record<string,string> = { locked: 'มีผู้กำลังชำระเงิน', pending: 'รอ Manager ยืนยัน',
    excess: 'พบยอดชำระเกิน กรุณาติดต่อ Manager', checking: 'กำลังตรวจสอบสลิป' };
  private destroy$ = new Subject<void>();
  busy = false;
  error = '';
  seconds = 0;
  constructor(private line: LineTuitionService) {}
  private readonly calendar = new Intl.DateTimeFormat('th-TH', { month: 'long', year: 'numeric', timeZone: 'Asia/Bangkok' });
  period(month: string) { return this.calendar.format(new Date(month + '-01T00:00:00+07:00')); }
  get remaining() { return Math.floor(this.seconds / 60) + ':' + String(this.seconds % 60).padStart(2, '0'); }
  get months() { return [...new Set(this.view.children.flatMap(c => c.bills.map(b => b.month)))].sort().reverse(); }
  get names() { return this.view.children.filter(c => this.view.order?.students.includes(c.id)).map(c => c.name).join(' + '); }
  bill(c: Child) { return c.bills.find(b => b.month === this.month); }
  get payable() { return this.view.children.filter(c => this.bill(c)?.amount && !this.bill(c)?.status); }
  sum(rows: Child[]) { return rows.reduce((n,c) => n + (this.bill(c)?.amount || 0), 0); }
  ngOnInit() {
    if (this.view.order) this.month = this.view.order.month;
    this.month ||= this.months[0] || '';
    this.tick();
    interval(1000).pipe(takeUntil(this.destroy$)).subscribe(() => this.tick());
    interval(15000).pipe(takeUntil(this.destroy$)).subscribe(() => {
      if (!document.hidden && (this.view.order || this.view.children.some(c => this.bill(c)?.status))) this.request();
    });
  }
  private tick() {
    const order = this.view.order;
    this.seconds = order ? Math.max(0, Math.ceil((Date.parse(order.until) - Date.now()) / 1000)) : 0;
    if (order && !this.seconds) { this.view.order = undefined; this.request(); }
  }
  pay(rows: Child[]) { this.request({ action: 'pay', students: rows.map(c => c.id), amount: this.sum(rows) }); }
  cancel() {
    if (confirm('ยืนยันว่าคุณยังไม่ได้โอนเงินและต้องการยกเลิก QR นี้หรือไม่')) {
      this.request({ action: 'cancel', orderId: this.view.order?.id });
    }
  }
  request(data: object = {}) {
    if (this.busy) return;
    this.busy = true;
    this.error = '';
    this.line.family<FamilyView>({ ...data, idToken: this.token, month: this.month }).pipe(takeUntil(this.destroy$)).subscribe({
      next: view => { this.view = { ...this.view, ...view }; this.month ||= this.months[0] || ''; this.busy = false; this.tick(); },
      error: err => { this.busy = false; this.view.order = undefined; this.error = err.error?.message || 'กรุณาลองใหม่'; }
    });
  }
  ngOnDestroy() { this.destroy$.next(); this.destroy$.complete(); }
}
