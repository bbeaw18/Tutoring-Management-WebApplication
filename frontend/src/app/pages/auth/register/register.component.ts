import { Component, OnInit, OnDestroy, AfterViewInit, ChangeDetectorRef, ElementRef, NgZone } from '@angular/core';
import { CommonModule } from '@angular/common';
import { ReactiveFormsModule, FormBuilder, FormGroup, Validators, AbstractControl, ValidationErrors } from '@angular/forms';
import { Router, RouterModule } from '@angular/router';
import { Subject, takeUntil } from 'rxjs';
import { gsap } from 'gsap';
import { AuthService } from '../../../services/auth.service';
import { IAuthResponse, IRegisterRequest } from '../../../interfaces/user.interface';
import { getPaymentChannelGroups } from '../../../shared/constants/payment-channels';

@Component({
  selector: 'app-register',
  standalone: true,
  imports: [CommonModule, ReactiveFormsModule, RouterModule],
  templateUrl: './register.component.html',
  styleUrls: ['./register.component.css']
})
export class RegisterComponent implements OnInit, OnDestroy, AfterViewInit {
  currentStep: 'role' | 'form' | 'totp' = 'role';
  selectedRole: 'student' | 'teacher' | null = null;
  registerForm!: FormGroup;
  loading = false;
  errorMessage = '';
  totpQrCode = '';
  private pendingRegistration?: IRegisterRequest;
  totpSubmitted = false;
  totpForm!: FormGroup;
  showPassword = false;
  private readonly destroy$ = new Subject<void>();

  /** ตัวเลือกช่องทางรับเงิน (จัดกลุ่ม) */
  readonly paymentGroups = getPaymentChannelGroups();

  // ตัวเลือกระดับชั้น (นักเรียน) — จัดกลุ่มด้วย optgroup
  readonly academicYearGroups = [
    { group: 'ประถม',        items: ['ป.1', 'ป.2', 'ป.3', 'ป.4', 'ป.5', 'ป.6'] },
    { group: 'มัธยม',        items: ['ม.1', 'ม.2', 'ม.3', 'ม.4', 'ม.5', 'ม.6'] },
    { group: 'มหาวิทยาลัย',  items: ['ปีที่ 1', 'ปีที่ 2', 'ปีที่ 3', 'ปีที่ 4', 'ปีที่ 5', 'ปีที่ 6'] },
    { group: 'อื่นๆ',        items: ['เด็กซิ่ว/สอบเทียบ GED'] }
  ];

  // ตัวเลือกความเกี่ยวข้องผู้ปกครอง — 'อื่นๆ' ต้องกรอกระบุเพิ่ม
  readonly guardianRelationOptions = ['บิดา', 'มารดา', 'พี่น้อง', 'อื่นๆ'];

  // Form sub-steps (multi-step wizard within the form step)
  formSubStep = 1;
  readonly totalFormSubSteps = 4;

  getStepProgress(): number {
    if (this.currentStep === 'role') return 8;
    if (this.currentStep === 'form') {
      // 16% per sub-step, between 16% and 80%
      return 16 + (this.formSubStep - 1) * 16;
    }
    return 100;
  }

  // Sub-step labels (changes for student vs teacher on step 3)
  get subStepLabels(): string[] {
    return ['ข้อมูลส่วนตัว', 'ข้อมูลติดต่อ',
            this.selectedRole === 'teacher' ? 'ข้อมูลการสอน' : 'ข้อมูลการเรียน',
            'ตั้งรหัสผ่าน'];
  }

  /** Required fields per sub-step */
  private subStepFields(step: number): string[] {
    if (step === 1) return ['firstName', 'lastName', 'nickname', 'age', 'gender'];
    if (step === 2) return ['email', 'phone', 'lineId', 'nationalId'];
    if (step === 3) {
      return this.selectedRole === 'teacher'
        ? ['university', 'paymentChannel', 'bankAccountNumber']
        : ['academicYear', 'guardianName', 'guardianRelation', 'guardianRelationOther', 'parentContact', 'addressDetail',
           'subdistrict', 'district', 'province', 'postalCode'];
    }
    if (step === 4) return ['password', 'confirmPassword'];
    return [];
  }

  /** True if current sub-step's fields are all valid */
  isSubStepValid(step: number): boolean {
    if (!this.registerForm) return false;
    const fields = this.subStepFields(step);
    for (const f of fields) {
      const ctrl = this.registerForm.get(f);
      if (ctrl && ctrl.invalid) return false;
    }
    if (step === 4 && this.registerForm.hasError('passwordMismatch')) return false;
    if (step === 3 && this.selectedRole === 'student') {
      if (this.registerForm.hasError('parentPhoneSame')) return false;
      if (this.registerForm.hasError('guardianOtherRequired')) return false;
    }
    return true;
  }

  goNextSubStep(): void {
    // Mark fields touched for validation feedback
    const fields = this.subStepFields(this.formSubStep);
    fields.forEach(f => this.registerForm.get(f)?.markAsTouched());
    if (!this.isSubStepValid(this.formSubStep)) {
      this.showStepError();
      return;
    }
    this.errorMessage = '';
    if (this.formSubStep < this.totalFormSubSteps) this.formSubStep++;
  }

  clearFeedback(): void {
    this.errorMessage = '';
  }

  private showStepError(): void {
    // Read the same visible error the applicant will find beside the focused input.
    this.changes.detectChanges();
    const root = this.host.nativeElement;
    const error = root.querySelector<HTMLElement>('#parentPhoneSame') || root.querySelector<HTMLElement>('.section .field-error');
    this.errorMessage = error?.textContent?.trim() || 'กรุณาตรวจสอบข้อมูลที่กรอก';
    error?.closest('.field')?.querySelector<HTMLElement>('input, select')?.focus();
  }

  goPrevSubStep(): void {
    this.errorMessage = '';
    if (this.formSubStep > 1) this.formSubStep--;
  }

  // Animation hooks (Phase 0 v2)
  private reducedMotion = false;
  private heroTl?: gsap.core.Timeline;
  private interactionCleanup?: () => void;

  constructor(
    private formBuilder: FormBuilder,
    private authService: AuthService,
    private router: Router,
    private host: ElementRef<HTMLElement>,
    private changes: ChangeDetectorRef,
    private zone: NgZone
  ) {}

  ngOnInit(): void {
    this.initializeTotpForm();
  }

  ngAfterViewInit(): void {
    this.reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    if (this.reducedMotion) return;
    this.zone.runOutsideAngular(() => {
      this.runHeroTimeline();
      this.runFormEntrance();
      this.bindInteractions();
    });
  }

  ngOnDestroy(): void {
    this.destroy$.next();
    this.destroy$.complete();
    this.heroTl?.kill();
    this.interactionCleanup?.();
    gsap.killTweensOf(this.host.nativeElement.querySelectorAll('*'));
  }

  private runHeroTimeline(): void {
    const root = this.host.nativeElement;
    const title = root.querySelectorAll<SVGTextElement>('.board-title text');
    const eqParts = root.querySelectorAll<SVGTextElement>('.board-eq .eq-part');
    const bonds = root.querySelectorAll<SVGLineElement>('.board-mol .bond');
    const atoms = root.querySelectorAll<SVGGElement>('.board-mol .atom');
    const orbit = root.querySelector<SVGEllipseElement>('.board-mol .orbit');
    if (!eqParts.length) return;

    this.heroTl = gsap.timeline({ delay: 0.25 });
    this.heroTl
      .to(title, { opacity: 1, y: 0, duration: 0.6, ease: 'power3.out' })
      .to(eqParts, { opacity: 1, y: 0, duration: 0.5, stagger: 0.06, ease: 'power2.out' }, '-=0.35')
      .to(bonds, { strokeDashoffset: 0, duration: 0.6, stagger: 0.2, ease: 'power2.out' }, '-=0.4')
      .to(atoms, { opacity: 1, scale: 1, duration: 0.55, stagger: 0.12, ease: 'power3.out' }, '-=0.5');

    if (orbit) {
      gsap.to(orbit, { opacity: 0.4, duration: 0.6, delay: 1.6, ease: 'power2.out' });
      gsap.to(orbit, { rotate: 360, duration: 24, ease: 'none', repeat: -1, transformOrigin: '60px 0px' });
    }
  }

  private runFormEntrance(): void {
    const items = this.host.nativeElement.querySelectorAll<HTMLElement>('[data-anim]');
    if (!items.length) return;
    gsap.fromTo(items,
      { opacity: 0, y: 14 },
      { opacity: 1, y: 0, duration: 0.45, stagger: 0.07, ease: 'power3.out', delay: 0.15 });
  }

  private bindInteractions(): void {
    const root = this.host.nativeElement;

    const onMove = (e: MouseEvent) => {
      const t = e.target as HTMLElement;
      const btn = t.closest?.('.cta:not(.cta-ghost):not(:disabled)') as HTMLElement | null;
      if (!btn) return;
      const r = btn.getBoundingClientRect();
      const dx = (e.clientX - (r.left + r.width / 2)) / (r.width / 2);
      const dy = (e.clientY - (r.top + r.height / 2)) / (r.height / 2);
      gsap.to(btn, { x: dx * 4, y: dy * 2.5, duration: 0.4, ease: 'power3.out' });
    };
    const onOut = (e: Event) => {
      const t = e.target as HTMLElement;
      const btn = t.closest?.('.cta') as HTMLElement | null;
      if (!btn) return;
      gsap.to(btn, { x: 0, y: 0, duration: 0.5, ease: 'power3.out' });
    };
    const onDown = (e: PointerEvent) => {
      const t = e.target as HTMLElement;
      const btn = t.closest?.('.cta:not(.cta-ghost)') as HTMLElement | null;
      if (!btn) return;
      btn.classList.remove('is-rippling');
      void btn.offsetWidth;
      btn.classList.add('is-rippling');
      window.setTimeout(() => btn.classList.remove('is-rippling'), 700);
    };

    root.addEventListener('mousemove', onMove);
    root.addEventListener('mouseleave', onOut, true);
    root.addEventListener('pointerdown', onDown);
    this.interactionCleanup = () => {
      root.removeEventListener('mousemove', onMove);
      root.removeEventListener('mouseleave', onOut, true);
      root.removeEventListener('pointerdown', onDown);
    };
  }

  selectRole(role: 'student' | 'teacher'): void {
    this.selectedRole = role;
    this.currentStep = 'form';
    this.formSubStep = 1;
    this.initializeForm();
    this.errorMessage = '';
  }

  initializeTotpForm(): void {
    this.totpForm = this.formBuilder.group({
      otp: ['', [Validators.required, Validators.pattern(/^\d{6}$/)]]
    });
  }

  initializeForm(): void {
    const requiredText = (control: AbstractControl) => String(control.value ?? '').trim() ? null : { required: true };
    const commonValidators = {
      firstName: ['', requiredText],
      lastName: ['', requiredText],
      nickname: ['', requiredText],
      email: ['', [Validators.required, Validators.email]],
      phone: ['', [Validators.required, Validators.pattern(/^0[0-9]{8,9}$/)]],
      password: ['', [Validators.required, Validators.minLength(6)]],
      confirmPassword: ['', Validators.required],
      enableTotp: [false],
      lineId: ['', requiredText],
      age: ['', [Validators.required, Validators.min(1), Validators.max(120)]],
      gender: ['', Validators.required],
      nationalId: ['', [Validators.required, Validators.pattern(/^\d{13}$/)]]
    };

    if (this.selectedRole === 'student') {
      this.registerForm = this.formBuilder.group({
        ...commonValidators,
        academicYear: ['', Validators.required],
        // ── ข้อมูลผู้ปกครอง + ที่อยู่ (บังคับ) ──
        guardianName: ['', requiredText],
        guardianRelation: ['', Validators.required],
        guardianRelationOther: [''],   // บังคับเมื่อเลือก 'อื่นๆ' (ผ่าน form-level validator)
        parentContact: ['', [Validators.required, Validators.pattern(/^[0-9]{9,10}$/)]],
        addressDetail: ['', requiredText],
        moo: [''],
        soi: [''],
        road: [''],
        subdistrict: ['', requiredText],
        district: ['', requiredText],
        province: ['', requiredText],
        postalCode: ['', [Validators.required, Validators.pattern(/^\d{5}$/)]]
      }, {
        validators: [this.passwordMatchValidator, this.parentPhoneValidator, this.guardianRelationOtherValidator]
      });
    } else {
      this.registerForm = this.formBuilder.group({
        ...commonValidators,
        paymentChannel: ['', Validators.required],
        university: ['', requiredText],
        bankAccountNumber: ['', [Validators.required, Validators.pattern(/^\d{10,15}$/)]]
      }, {
        validators: this.passwordMatchValidator
      });
    }
  }

  passwordMatchValidator(control: AbstractControl): ValidationErrors | null {
    const password = control.get('password');
    const confirmPassword = control.get('confirmPassword');
    if (!password || !confirmPassword) return null;
    return password.value === confirmPassword.value ? null : { passwordMismatch: true };
  }

  // เบอร์ผู้ปกครองต้องไม่ซ้ำกับเบอร์นักเรียน
  parentPhoneValidator(control: AbstractControl): ValidationErrors | null {
    const phone  = (control.get('phone')?.value || '').trim();
    const parent = (control.get('parentContact')?.value || '').trim();
    if (!/^0[0-9]{8,9}$/.test(phone) || !parent) return null;
    return phone === parent ? { parentPhoneSame: true } : null;
  }

  // เลือก "อื่นๆ" ต้องระบุความเกี่ยวข้องเพิ่ม
  guardianRelationOtherValidator(control: AbstractControl): ValidationErrors | null {
    const rel   = control.get('guardianRelation')?.value;
    const other = (control.get('guardianRelationOther')?.value || '').trim();
    if (rel === 'อื่นๆ' && !other) return { guardianOtherRequired: true };
    return null;
  }

  get f() {
    return this.registerForm.controls;
  }

  get otpf() {
    return this.totpForm.controls;
  }

  goBackToRole(): void {
    this.currentStep = 'role';
    this.selectedRole = null;
    this.errorMessage = '';
  }

  goBackToForm(): void {
    this.pendingRegistration = undefined;
    this.totpQrCode = '';
    this.totpForm.reset();
    this.currentStep = 'form';
    this.totpSubmitted = false;
    this.errorMessage = '';
  }

  onSubmit(): void {
    if (this.loading) return;
    if (this.formSubStep < this.totalFormSubSteps) {
      this.goNextSubStep();
      return;
    }
    this.clearFeedback();
    if (this.registerForm.invalid) {
      this.registerForm.markAllAsTouched();
      this.formSubStep = [1, 2, 3, 4].find(step => !this.isSubStepValid(step)) || this.formSubStep;
      this.showStepError();
      return;
    }

    this.loading = true;
    const { confirmPassword, guardianRelationOther, ...registerData } = this.registerForm.value;
    // ถ้าเลือก "อื่นๆ" ใช้ค่าที่ระบุเป็นความเกี่ยวข้องจริง
    if (this.selectedRole === 'student' && registerData.guardianRelation === 'อื่นๆ') {
      registerData.guardianRelation = (guardianRelationOther || '').trim();
    }
    const payload = {
      ...registerData,
      role: this.selectedRole
    };

    this.authService.register(payload).pipe(takeUntil(this.destroy$)).subscribe({
      next: (response: IAuthResponse) => {
        this.loading = false;

        if (!payload.enableTotp) {
          this.registrationComplete();
          return;
        }
        if (!response.setupChallenge || !response.qrCode) {
          this.errorMessage = 'ไม่สามารถเริ่มตั้งค่า Google Authenticator ได้ กรุณาโหลดหน้าใหม่';
          return;
        }
        this.pendingRegistration = { ...payload, setupChallenge: response.setupChallenge };
        this.currentStep = 'totp';
        this.totpQrCode = response.qrCode;
      },
      error: (error: any) => {
        this.loading = false;
        this.showRegistrationError(error);
      }
    });
  }

  private showRegistrationError(error: { status: number; error?: { message?: string; data?: { field?: string } } }): void {
    const message = error.error?.message || '';
    const field = error.error?.data?.field;
    const step = field && [1, 2, 3, 4].find(index => this.subStepFields(index).includes(field));
    if (field && step && this.registerForm.contains(field)) {
      this.goBackToForm();
      this.formSubStep = step;
      this.changes.detectChanges();
      const control = this.registerForm.get(field)!;
      control.setErrors({ ...control.errors, server: this.translateBackendError(message) });
      control.markAsTouched();
      this.host.nativeElement.querySelector<HTMLElement>(`[formControlName="${field}"]`)?.focus();
    }
    this.errorMessage = error.status === 0 ? 'เชื่อมต่อระบบไม่ได้ กรุณาตรวจอินเทอร์เน็ตแล้วลองอีกครั้ง'
      : error.status === 429 ? 'มีการส่งคำขอหลายครั้ง กรุณารอสักครู่แล้วลองอีกครั้ง'
      : this.translateBackendError(message);
  }

  private translateBackendError(msg: string): string {
    if (!msg) return 'สมัครสมาชิกล้มเหลว โปรดลองอีกครั้ง';
    if (msg.includes('Email already registered') || msg.includes('อีเมลนี้ถูกใช้งานแล้ว'))
      return 'อีเมลนี้ถูกใช้งานแล้ว กรุณาใช้อีเมลอื่น หรือเข้าสู่ระบบด้วยอีเมลนี้';
    if (msg.includes('เบอร์โทรนี้ถูกใช้งาน') || msg.includes('phone already'))
      return this.selectedRole === 'student'
        ? 'เบอร์โทรนักเรียนนี้มีบัญชีอยู่แล้ว กรุณาตรวจเบอร์ในช่องเบอร์โทรนักเรียน หรือเข้าสู่ระบบด้วยบัญชีเดิม'
        : 'เบอร์โทรครูนี้มีบัญชีอยู่แล้ว กรุณาตรวจเบอร์หรือเข้าสู่ระบบด้วยบัญชีเดิม';
    if (msg.includes('ไม่อนุญาตให้ใช้อีเมลชั่วคราว'))
      return 'อีเมลชั่วคราว (disposable) ใช้สมัครไม่ได้ กรุณาใช้อีเมลถาวร เช่น Gmail / Outlook / มหาวิทยาลัย';
    if (msg.includes('ไม่พบโดเมน'))
      return 'ไม่พบโดเมนอีเมลนี้ กรุณาตรวจสอบการสะกด (เช่น gmail.com ไม่ใช่ gmial.com)';
    if (msg.includes('ไม่มี mail server') || msg.includes('ไม่สามารถยืนยันได้'))
      return 'โดเมนอีเมลนี้ไม่มี mail server กรุณาตรวจสอบการสะกด หรือใช้อีเมลอื่น';
    if (msg.includes('เป็นโดเมนสำรอง'))
      return 'โดเมนนี้เป็นโดเมนสำรองที่ใช้ทดสอบเท่านั้น กรุณาใช้อีเมลจริง';
    if (msg.includes('รูปแบบอีเมลไม่ถูกต้อง'))
      return 'รูปแบบอีเมลไม่ถูกต้อง (ตัวอย่าง: name@gmail.com)';
    if (msg.includes('รูปแบบเบอร์โทรไม่ถูกต้อง'))
      return 'รูปแบบเบอร์โทรไม่ถูกต้อง กรุณากรอก 10 หลัก เช่น 0812345678';
    if (msg.includes('Missing required fields'))
      return 'กรุณากรอกข้อมูลให้ครบทุกช่อง';
    if (msg.includes('Invalid role'))
      return 'ประเภทบัญชีไม่ถูกต้อง กรุณาเริ่มสมัครใหม่';
    if (msg.includes('Teacher requires'))
      return 'กรุณากรอกข้อมูลครูให้ครบ: Line ID, ช่องทางรับเงิน, อายุ, เพศ, มหาวิทยาลัย';
    if (msg.includes('Student requires'))
      return 'กรุณากรอกข้อมูลนักเรียนให้ครบ: Line ID, อายุ, เพศ, ชั้นปี';
    // L2: specific check ต้องมาก่อน generic check (เดิม generic match ก่อน ทำให้ข้อความ specific ไม่ทำงาน)
    if (msg.includes('เลขบัตรประชาชนนี้ถูกใช้งาน') || msg.includes('nationalId already'))
      return 'เลขบัตรประชาชนนี้ถูกลงทะเบียนในระบบแล้ว กรุณาตรวจสอบอีกครั้ง';
    if (msg.includes('เลขบัตรประชาชน') || msg.includes('nationalId'))
      return msg;
    if (msg.includes('ชื่อบัญชีธนาคารต้องตรงกับ') || msg.includes('bankAccountName'))
      return msg;
    if (msg.includes('ครูต้องกรอกเลขบัญชี'))
      return 'กรุณากรอกเลขบัญชีธนาคารและชื่อบัญชีให้ครบ';
    // ถ้าไม่ตรงเงื่อนไขข้างบน ส่งคืน message เดิมของ backend
    return msg;
  }

  verifyTotp(): void {
    this.totpSubmitted = true;
    this.errorMessage = '';

    if (this.totpForm.invalid) {
      this.errorMessage = 'กรุณากรอกรหัส 6 หลักจาก Google Authenticator';
      this.host.nativeElement.querySelector<HTMLElement>('#otp')?.focus();
      return;
    }

    this.loading = true;
    if (!this.pendingRegistration) {
      this.goBackToForm();
      this.loading = false;
      return;
    }
    const otp = this.totpForm.get('otp')?.value;
    this.authService.register({ ...this.pendingRegistration, otp }).pipe(takeUntil(this.destroy$)).subscribe({
      next: () => {
        this.loading = false;
        this.registrationComplete();
      },
      error: (error: any) => {
        this.loading = false;
        this.showRegistrationError(error);
      }
    });
  }

  private registrationComplete(): void {
    this.pendingRegistration = undefined;
    this.router.navigate(['/login'], {
      queryParams: { message: this.selectedRole === 'teacher'
        ? 'สมัครสมาชิกสำเร็จ กรุณารอผู้ดูแลอนุมัติบัญชีครูก่อนเข้าสู่ระบบ'
        : 'สมัครสมาชิกสำเร็จ กรุณาเข้าสู่ระบบ' }
    });
  }
}
