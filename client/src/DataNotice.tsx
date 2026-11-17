import { useEffect, useState } from 'react';
import { api } from './api';

export function DataNotice({ onClose }: { onClose(): void }) {
  const [cfg, setCfg] = useState<any>(null);
  useEffect(() => { api('/config').then(setCfg).catch(() => {}); }, []);
  return (
    <div className="drawer-wrap center" onClick={onClose}>
      <div className="dialog wide-dialog" role="dialog" aria-modal="true" aria-label="데이터 처리 안내" onClick={(e) => e.stopPropagation()}>
        <h3>데이터 처리 안내</h3>
        <h4>이 서버에 저장되는 것</h4>
        <ul>
          <li>업로드한 원본 PDF — 별도 폴더에 원본 그대로 보관하며 수정하지 않습니다.</li>
          <li>파생 데이터 — 추출 텍스트·좌표, 번역, 용어집, 요약, 하이라이트·메모, 마지막 읽은 위치. 원본과 분리된 데이터베이스에 저장됩니다.</li>
          <li>계정 — 이메일과 비밀번호 해시(scrypt). 비밀번호 원문은 저장하지 않습니다. 잠긴 PDF의 비밀번호도 저장하지 않습니다.</li>
        </ul>
        <h4>외부 서비스로 전송되는 것</h4>
        <ul>
          {cfg?.engine === 'local'
            ? <li>번역·요약: 이 서버 안의 로컬 번역 모델(NLLB-200)과 규칙 기반 추출 요약으로 처리하므로 <b>문서 내용이 외부로 전송되지 않습니다</b>. 최초 1회 번역 모델 파일(약 850MB)을 Hugging Face에서 내려받아 서버의 모델 폴더에 저장합니다.</li>
            : <li>번역·요약·구절 대응: 문서에서 추출한 <b>텍스트</b>(문장, 절 제목, 논문 제목, 용어집)가 Anthropic Claude API{cfg?.model && cfg.engine === 'anthropic' ? ` (${cfg.model})` : ''}로 전송됩니다. PDF 파일과 이미지, 계정 정보는 전송하지 않습니다.</li>}
          <li>OCR: 스캔 페이지는 이 서버 안에서 tesseract.js로 인식합니다. 페이지 이미지는 외부로 보내지 않습니다. 단, 최초 실행 시 OCR 언어 데이터({cfg?.ocrLangs ?? 'eng'})를 공개 CDN에서 내려받습니다.</li>
          <li>글꼴: 화면 글꼴을 Google Fonts에서 불러옵니다(문서 내용은 전송되지 않음).</li>
        </ul>
        <p className="fine">현재 번역 엔진: {cfg ? (cfg.llmConfigured ? cfg.engineLabel : '미설정') : '확인 중'}.{cfg?.engine === 'anthropic' ? ' Anthropic의 API 데이터 보관 정책은 Anthropic 공식 문서를 확인하세요.' : ''}</p>
        <h4>삭제</h4>
        <p>논문 목록에서 “삭제”를 누르면 원본 PDF와 모든 파생 데이터(번역·요약·하이라이트·메모·읽기 위치)를 서버에서 지웁니다. 각 기기 브라우저에 남은 임시 사본(하이라이트 캐시)은 같은 기기에서 문서를 다시 열지 않으면 사용되지 않으며, 브라우저 사이트 데이터 삭제로 지울 수 있습니다.</p>
        <div className="row-end"><button type="button" className="btn" onClick={onClose}>확인</button></div>
      </div>
    </div>
  );
}
