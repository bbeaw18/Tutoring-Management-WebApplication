import { CommonModule } from '@angular/common';
import { Component, OnDestroy, OnInit } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { LineLoginComponent } from './line-login.component';
import { Subject } from 'rxjs';
import { takeUntil } from 'rxjs/operators';
import { AuthService } from '../../../services/auth.service';
import { LineConnection, LineTuitionService } from '../../../services/line-tuition.service';
import { TermsAgreementComponent } from '../../../shared/components/terms-agreement/terms-agreement.component';
import { getRequiredTermsForRole, TERMS_VERSION } from '../../../shared/constants/terms';
import { FamilyBillComponent, FamilyView } from './family-bill.component';
import { PaymentComponent } from '../payment/payment.component';

interface LiffSdk {
  init(config: { liffId: string }): Promise<void>;
  isLoggedIn(): boolean;
  login(options: { redirectUri: string }): void;
  getIDToken(): string | null;
  getAccessToken(): string | null;
  isInClient(): boolean;
  closeWindow(): void;
}

@Component({
  standalone: true,
  imports: [CommonModule, FormsModule, LineLoginComponent, FamilyBillComponent, PaymentComponent, TermsAgreementComponent],
  templateUrl: './line-tuition.component.html',
  styleUrls: ['./line-link.css', './line-tuition.component.css']
})
export class LineTuitionComponent implements OnInit, OnDestroy {
  private readonly destroy$ = new Subject<void>();
  private sdk?: LiffSdk;
  private destroyed = false;
  returnUrl = '/line/tuition';
  lineQuery: Record<string, string> = {};
  linkedNow = false;
  closeAttempted = false;
  sessionNotice = '';
  reminderRound = '';
  reminderMonth = '';
  ready = false;
  familyEnabled = false;
  slipsEnabled = false;
  family?: FamilyView;
  invite = '';
  preview?: { name: string; manager: boolean; accepted?: boolean };
  get token() { return this.sdk?.getIDToken() || ''; }
  busy = false;
  error = '';
  connection?: LineConnection;
  optedIn = false;
  submittingTerms = false;

  constructor(public auth: AuthService, private line: LineTuitionService) {}

  ngOnInit(): void {
    this.line.config().pipe(takeUntil(this.destroy$)).subscribe({
      next: async ({ liffId, family, slips }) => {
        this.familyEnabled = !!family;
        this.slipsEnabled = !!slips;
        if (!liffId) {
          this.error = 'ระบบยังไม่ได้ตั้งค่าการเปิดบิลผ่าน LINE';
          return;
        }
        try {
          this.sdk = await this.loadLiff();
          if (this.destroyed) return;
          await this.sdk.init({ liffId });
          if (this.destroyed) return;
          const query = new URLSearchParams(window.location.search);
          const round = query.get('tuitionRound') || '';
          const month = query.get('tuitionMonth') || '';
          const validMonth = /^\d{4}-(0[1-9]|1[0-2])$/;
          if (validMonth.test(round)) {
            this.reminderRound = round;
            const returnQuery = new URLSearchParams({ tuitionRound: round });
            if (validMonth.test(month) && month < round) {
              this.reminderMonth = month;
              returnQuery.set('tuitionMonth', month);
            }
            returnQuery.forEach((value, key) => this.lineQuery[key] = value);
            this.returnUrl = `/line/tuition?${returnQuery}`;
          }
          this.invite = query.get('guardianInvite') || '';
          if (query.has('guardianInvite') && (!this.familyEnabled || !this.invite)) {
            this.error = 'เปิดคำเชิญนี้ไม่ได้ กรุณาติดต่อสถาบันเพื่อขอ QR ใหม่';
            return;
          }
          if (this.familyEnabled) {
            if (this.invite) this.returnUrl = '/line/tuition?guardianInvite=' + encodeURIComponent(this.invite);
            if (this.lineLoggedIn) { this.loadFamily(); return; }
          }
          this.ready = true;
          if (this.lineLoggedIn) this.onAuthenticated();
        } catch {
          if (!this.destroyed) this.error = 'เปิดหน้าค่าเรียนใน LINE ไม่สำเร็จ กรุณาลองเปิดจากเมนูอีกครั้ง';
        }
      },
      error: () => { this.error = 'โหลดการตั้งค่า LINE ไม่สำเร็จ'; }
    });
  }

  get lineLoggedIn(): boolean {
    return this.sdk?.isLoggedIn() === true;
  }

  get showBills(): boolean {
    if (!this.ready || this.invite || this.linkedNow || !this.lineLoggedIn) return false;
    return !!this.family?.guardian || (!!this.connection?.matches && this.auth.isLoggedIn() && !this.termsDoc);
  }

  get studentName(): string {
    const user = this.auth.getCurrentUser();
    return user ? `${user.firstName} ${user.lastName}` : '';
  }

  get canClose(): boolean {
    return !!this.sdk?.isInClient?.() && !!this.sdk.closeWindow;
  }

  close(): void {
    this.closeAttempted = true;
    try { this.sdk?.closeWindow(); } catch { /* Keep the manual close instructions visible. */ }
  }

  onAuthenticated(): void {
    this.sessionNotice = '';
    if (!this.auth.isLoggedIn() || this.auth.getUserRole() !== 'student' || this.termsDoc) return;
    if (this.familyEnabled && !this.family) this.loadFamily();
    else this.loadConnection();
  }

  logout(): void {
    if (this.busy || this.submittingTerms) return;
    this.sessionNotice = this.connection?.linked
      ? 'ออกจากระบบ KMS แล้ว บัญชี LINE ยังเชื่อมอยู่'
      : 'ออกจากระบบ KMS แล้ว';
    this.auth.clearSession();
    this.linkedNow = false;
    this.closeAttempted = false;
    this.family = undefined;
    this.connection = undefined;
    this.error = '';
    this.optedIn = false;
  }

  get termsDoc() {
    const user = this.auth.getCurrentUser();
    return user?.role === 'student' ? getRequiredTermsForRole(user.role).find(
      doc => user.acceptedTerms?.[doc.docType]?.version !== TERMS_VERSION
    ) : undefined;
  }

  acceptTerms(): void {
    const doc = this.termsDoc;
    if (!doc || this.submittingTerms) return;
    this.submittingTerms = true;
    this.auth.acceptTerms(doc.docType, TERMS_VERSION).pipe(takeUntil(this.destroy$)).subscribe({
      next: () => {
        this.submittingTerms = false;
        this.onAuthenticated();
      },
      error: () => {
        this.submittingTerms = false;
        this.error = 'บันทึกข้อตกลงไม่สำเร็จ กรุณาลองอีกครั้ง';
      }
    });
  }

  retry(): void { window.location.reload(); }

  loginLine(): void {
    this.sdk?.login({ redirectUri: new URL(this.returnUrl, window.location.origin).href });
  }

  save(): void {
    const idToken = this.sdk?.getIDToken();
    if (this.busy || !this.connection) return;
    if (!idToken || !this.sdk) {
      this.error = 'การเชื่อมต่อ LINE หมดอายุ กรุณาเปิดจากแชทอีกครั้ง';
      return;
    }
    const firstLink = !this.connection.linked;
    this.busy = true;
    this.error = '';
    this.line.save(idToken, this.sdk.getAccessToken(), this.optedIn)
      .pipe(takeUntil(this.destroy$))
      .subscribe({
        next: connection => {
          this.displayConnection(connection);
          this.linkedNow = firstLink && connection.linked && connection.matches;
          if (!this.linkedNow && this.familyEnabled) this.loadFamily();
        },
        error: err => this.showError(err)
      });
  }

  unlink(): void {
    if (this.busy || !this.connection?.linked) return;
    if (!window.confirm(`ยกเลิกการผูก LINE ของ ${this.studentName} และออกจากระบบ KMS หรือไม่?\nLINE ที่ผูกไว้จะหยุดรับแจ้งเตือนค่าเรียนของนักเรียนคนนี้`)) return;
    this.busy = true;
    this.error = '';
    this.line.unlink().pipe(takeUntil(this.destroy$)).subscribe({
      next: () => {
        this.busy = false;
        this.logout();
        this.sessionNotice = 'ยกเลิกการผูก LINE และออกจากระบบ KMS แล้ว';
      },
      error: err => this.showError(err)
    });
  }

  ngOnDestroy(): void {
    this.destroyed = true;
    this.destroy$.next();
    this.destroy$.complete();
  }

  loadFamily(accept = false) {
    if (this.busy) return;
    this.busy = true;
    this.error = '';
    this.line.family<FamilyView & { name: string; manager: boolean; accepted?: boolean }>({
      idToken: this.token, invite: this.invite, month: this.reminderMonth,
      action: accept ? 'accept' : 'view', accessToken: accept ? this.sdk?.getAccessToken() : undefined
    }).pipe(takeUntil(this.destroy$)).subscribe({
      next: data => {
        this.ready = true;
        this.busy = false;
        if (this.invite) {
          if (data.accepted) {
            this.linkedNow = true;
            this.invite = '';
            history.replaceState(null, '', '/line/tuition');
          } else this.preview = data;
          return;
        }
        this.family = data;
        if (!data.guardian) this.onAuthenticated();
      },
      error: err => this.showError(err)
    });
  }

  private loadConnection(): void {
    this.error = '';
    const token = this.sdk?.getIDToken();
    if (!token) {
      this.error = 'LINE ไม่ส่งข้อมูลยืนยันตัวตน กรุณาเปิดเมนูใหม่';
      return;
    }
    this.busy = true;
    this.line.status(token).pipe(takeUntil(this.destroy$)).subscribe({
      next: connection => this.displayConnection(connection),
      error: err => this.showError(err)
    });
  }

  private displayConnection(connection: LineConnection): void {
    this.connection = connection;
    this.optedIn = connection.optedIn;
    this.busy = false;
  }

  private showError(err: { error?: { message?: string } }): void {
    this.error = err.error?.message || 'ติดต่อระบบ LINE ไม่สำเร็จ กรุณาลองใหม่';
    this.busy = false;
  }

  private loadLiff(): Promise<LiffSdk> {
    const sdkWindow = window as Window & { liff?: LiffSdk };
    if (sdkWindow.liff) return Promise.resolve(sdkWindow.liff);
    return new Promise((resolve, reject) => {
      const script = document.createElement('script');
      script.src = 'https://static.line-scdn.net/liff/edge/2/sdk.js';
      script.onload = () => sdkWindow.liff ? resolve(sdkWindow.liff) : reject();
      script.onerror = reject;
      document.head.appendChild(script);
    });
  }
}
