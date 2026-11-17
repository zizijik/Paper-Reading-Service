export function DataNotice({ onClose }: { onClose(): void }) {
  return (
    <div className="drawer-wrap center" onClick={onClose}>
      <div className="dialog wide-dialog" role="dialog" aria-modal="true" aria-label="데이터 처리 안내" onClick={(e) => e.stopPropagation()}>
        <h3>데이터 처리 안내</h3>
        <h4>저장되는 곳</h4>
        <ul>
          <li>원본 PDF — 이 페이지(Claude Artifact)의 파일 저장소. 원본은 수정하지 않습니다. 페이지를 함께 쓰도록 공유받은 편집자는 파일 저장소를 볼 수 있습니다.</li>
          <li>파생 데이터 — 문서 구조(문장·좌표), 번역, 용어집, 요약, 수식·표 재구성, 하이라이트·메모, 읽던 위치. 이 페이지의 데이터베이스 중 <b>내 계정 전용 공간</b>에 저장되며, 페이지 소유자를 포함해 다른 사람은 읽을 수 없습니다.</li>
          <li>이 기기 — 화면 설정, 저장 대기 중인 메모 사본(연결이 끊겼을 때 잃지 않도록).</li>
        </ul>
        <h4>Claude에게 보내는 것</h4>
        <ul>
          <li>번역·요약·구절 대응: 문서에서 추출한 문장, 절 제목, 논문 제목, 용어집.</li>
          <li>수식·표 재구성: 해당 부분을 잘라낸 페이지 이미지. 스캔 PDF: 페이지 이미지 전체.</li>
          <li>요청은 내 Claude 계정으로 처리되며 사용량이 내 요금제에서 차감됩니다. 첫 요청 때 허용 여부를 묻습니다.</li>
        </ul>
        <h4>삭제</h4>
        <p>목록에서 “삭제”를 누르면 원본 PDF와 그 논문의 모든 파생 데이터를 지웁니다. 되돌릴 수 없습니다.</p>
        <div className="row-end"><button type="button" className="btn" onClick={onClose}>확인</button></div>
      </div>
    </div>
  );
}
